// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

const {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} = require("@aws-sdk/client-s3");
const { SSMClient, GetParameterCommand } = require("@aws-sdk/client-ssm");
const Sharp = require("sharp");
const { isRawKey, rawPreview } = require("./rawPreview");

const s3Client = new S3Client();
const S3_ORIGINAL_IMAGE_BUCKET = process.env.originalImageBucketName;
const S3_TRANSFORMED_IMAGE_BUCKET = process.env.transformedImageBucketName;
const TRANSFORMED_IMAGE_CACHE_TTL = process.env.transformedImageCacheTTL;
const MAX_IMAGE_SIZE = parseInt(process.env.maxImageSize);

// Lenslyst: gallery photo originals are moving to Cloudflare R2 (lens_server lib/photoStore), so
// they're read from there too (see fetchOriginal for the order); branding and video thumbnails stay on S3. The R2 read-only
// credentials are a SecureString SSM parameter (JSON: accountId, accessKeyId, secretAccessKey,
// buckets) named by r2ConfigParameter, read once per container. Without it, only S3 is read.
// `buckets` lists every environment's bucket (this one distribution serves production and
// development, like the S3 primary/secondary pair); keys never repeat across them.
const R2_CONFIG_PARAMETER = process.env.r2ConfigParameter;
const GALLERY_PHOTO_KEY = /^workspaces\/[^/]+\/galleries\/[^/]+\/files\//;
let r2Source = null; // Promise<{ client, buckets }>

function getR2Source() {
  if (!R2_CONFIG_PARAMETER) return null;
  r2Source ??= new SSMClient({})
    .send(new GetParameterCommand({ Name: R2_CONFIG_PARAMETER, WithDecryption: true }))
    .then((res) => {
      const config = JSON.parse(res.Parameter.Value);
      // Production's bucket first: nearly every read is a production photo, and each bucket tried
      // before the one that has it is a wasted round trip to R2
      const buckets = [...(config.buckets ?? (config.bucket ? [config.bucket] : []))].sort(
        (a, b) => Number(/prod/i.test(b)) - Number(/prod/i.test(a))
      );
      if (!buckets.length) throw new Error(`${R2_CONFIG_PARAMETER} names no R2 buckets`);
      return {
        buckets,
        client: new S3Client({
          region: "auto",
          endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
          credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
          // R2 doesn't support all of the SDK's default checksums
          requestChecksumCalculation: "WHEN_REQUIRED",
          responseChecksumValidation: "WHEN_REQUIRED",
        }),
      };
    })
    .catch((err) => {
      r2Source = null; // try again on the next request rather than staying broken
      throw err;
    });
  return r2Source;
}

// Lenslyst: a smaller copy of each large original (the "master"), kept in the transformed-images
// bucket under _masters/. A camera original is often 15-30 MB, and every size of a photo (tiles,
// full screen, dashboard thumbnails, AVIF and WebP of each) used to download it again from R2:
// 70% of downloads were repeats, and the waiting is billed. The first resize of a photo saves the
// master; every later one up to MASTER_MAX starts from it (~1 MB, same region). It expires with
// the rest of that bucket, and is simply made again on the next resize after that. Request paths
// always end in an operations segment (url-rewrite), so a master can't be requested directly.
const MASTER_MAX = 2560;
const MASTER_MIN_BYTES = 1.5 * 1024 * 1024; // smaller originals are quick to fetch as they are
const MASTER_FORMATS = new Set(["jpeg", "png", "webp", "heif", "tiff"]);
// v2: the shorter side is MASTER_MAX ("outside"). The first masters fitted inside a 2560 square, so a
// portrait's was ~1700px wide and its 2400px full-screen size came out soft; those are left to expire.
const masterKey = (key) => `_masters/v2/${key}`;

/** Whether a request can be served from the master: a resize that fits inside it. */
const fitsMaster = (ops) => {
  const width = ops.width ? parseInt(ops.width) : 0;
  const height = ops.height ? parseInt(ops.height) : 0;
  return (width > 0 || height > 0) && width <= MASTER_MAX && height <= MASTER_MAX;
};

/** The saved master, or null when there's none yet (or it can't be read: the original then serves). */
async function readMaster(key) {
  if (!S3_TRANSFORMED_IMAGE_BUCKET) return null;
  try {
    const out = await s3Client.send(new GetObjectCommand({ Bucket: S3_TRANSFORMED_IMAGE_BUCKET, Key: masterKey(key) }));
    return { body: await out.Body.transformToByteArray(), contentType: out.ContentType };
  } catch {
    return null;
  }
}

/** Save the master for an original worth one (large, still, a format worth keeping). Never throws. */
async function saveMaster(key, original, metadata, bytes) {
  if (!S3_TRANSFORMED_IMAGE_BUCKET) return;
  const large = bytes >= MASTER_MIN_BYTES || (metadata.width ?? 0) > MASTER_MAX || (metadata.height ?? 0) > MASTER_MAX;
  if (!large || !MASTER_FORMATS.has(metadata.format) || (metadata.pages ?? 1) > 1) return;
  try {
    // Upright (EXIF orientation applied), so a resize from it needs no rotation
    let master = original.clone().rotate().resize({ width: MASTER_MAX, height: MASTER_MAX, fit: "outside", withoutEnlargement: true });
    const contentType = metadata.hasAlpha ? "image/webp" : "image/jpeg";
    master = metadata.hasAlpha ? master.webp({ quality: 90, alphaQuality: 100 }) : master.jpeg({ quality: 90 });
    await s3Client.send(
      new PutObjectCommand({ Bucket: S3_TRANSFORMED_IMAGE_BUCKET, Key: masterKey(key), Body: await master.toBuffer(), ContentType: contentType })
    );
  } catch (error) {
    logError("Could not save the master", error);
  }
}

const isNotFound = (err) => err && (err.name === "NoSuchKey" || err.name === "NotFound" || err.$metadata?.httpStatusCode === 404);

// Lenslyst: watermarks. Clients know every photo's key, so a watermark they asked for in the URL
// could be dropped by deleting the parameter: the watermark is decided here, from the gallery's
// manifest, whatever the request says. lens_server (lib/watermark) writes the manifest to the S3
// originals bucket at watermarks/galleries/<galleryId>.json while a gallery is watermarked, and
// removes it when it's turned off; the mark itself is a ready-made PNG (drawn in the dashboard,
// already tinted) at the manifest's `image` key. Only the `nowm` op skips it, and url-rewrite only
// adds that for a valid creator token or per-photo signature.
// The manifest is read on every render (cache misses only), never kept in memory: a container
// holding an old "not watermarked" answer after the server flushed the cache would put clean
// copies straight back into it.
const WATERMARKED_KEY = /^workspaces\/[a-f0-9]{24}\/galleries\/([a-f0-9]{24})\/files\//;
const WATERMARK_POSITIONS = new Set(["centre", "corner", "tiled"]);
// Sizes as a share of the photo's shorter side, times the studio's size (manifest.scale, 0.5 to 2),
// and never wider or taller than 95% of the photo. lens_dashboard's watermark preview
// (lib/watermark.ts) draws with the same numbers, so what creators see is what clients get.
const WATERMARK_GEOMETRY = {
  centre: { maxWidth: 0.55, maxHeight: 0.25 },
  corner: { maxWidth: 0.22, maxHeight: 0.09, margin: 0.04 },
  tiled: { maxWidth: 0.24, maxHeight: 0.1, angle: -24, spacingX: 1.5, spacingY: 2 },
};

/** An object from the S3 originals buckets (production, then development), or null when neither has it */
async function readOriginalsObject(key) {
  const buckets = [S3_ORIGINAL_IMAGE_BUCKET, process.env.secondaryBucketName].filter(Boolean);
  for (const bucket of buckets) {
    try {
      const out = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      return Buffer.from(await out.Body.transformToByteArray());
    } catch (err) {
      if (isNotFound(err) || err?.name === "AccessDenied") continue;
      throw err;
    }
  }
  return null;
}

/** The watermark for this photo, or null. Throws when it can't tell: a clean copy is never the fallback. */
async function watermarkFor(key) {
  const match = key.match(WATERMARKED_KEY);
  if (!match) return null;
  const body = await readOriginalsObject(`watermarks/galleries/${match[1]}.json`);
  if (!body) return null;
  const manifest = JSON.parse(body.toString("utf8"));
  if (!manifest?.image || !WATERMARK_POSITIONS.has(manifest.position)) throw new Error(`Bad watermark manifest for ${key}`);
  const opacity = Math.min(1, Math.max(0.05, Number(manifest.opacity) || 0.4));
  const scale = Math.min(2, Math.max(0.5, Number(manifest.scale) || 1));
  return { image: manifest.image, position: manifest.position, opacity, scale };
}

// Marks, overlays: small, and the same few over and over (one studio's mark, a handful of sizes)
const markCache = new Map(); // `${image}|${opacity}` -> Promise<{ data, info }> with opacity applied
const overlayCache = new Map(); // `${image}|${opacity}|${scale}|${position}|${w}x${h}` -> Promise<composite options>
function remember(cache, key, make, max) {
  if (!cache.has(key)) {
    if (cache.size >= max) cache.delete(cache.keys().next().value);
    const made = make();
    made.catch(() => cache.delete(key));
    cache.set(key, made);
  }
  return cache.get(key);
}

const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };

function markAt(wm) {
  return remember(markCache, `${wm.image}|${wm.opacity}`, async () => {
    const png = await readOriginalsObject(wm.image);
    if (!png) throw new Error(`Watermark image ${wm.image} is missing`);
    const { data, info } = await Sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    for (let i = 3; i < data.length; i += 4) data[i] = Math.round(data[i] * wm.opacity);
    return { data, info };
  }, 20);
}

/** The mark scaled into a box (a share of the shorter side, times the size, inside the photo), as a PNG with its size */
async function scaledMark(wm, width, height, box) {
  const { data, info } = await markAt(wm);
  const short = Math.min(width, height);
  const boxW = Math.min(short * box.maxWidth * wm.scale, width * 0.95);
  const boxH = Math.min(short * box.maxHeight * wm.scale, height * 0.95);
  return Sharp(data, { raw: info })
    .resize({ width: Math.max(8, Math.round(boxW)), height: Math.max(8, Math.round(boxH)), fit: "inside" })
    .png()
    .toBuffer({ resolveWithObject: true });
}

/** What to composite over a width x height photo */
function overlayFor(wm, width, height) {
  return remember(overlayCache, `${wm.image}|${wm.opacity}|${wm.scale}|${wm.position}|${width}x${height}`, async () => {
    const short = Math.min(width, height);
    const g = WATERMARK_GEOMETRY[wm.position];
    if (wm.position === "centre") {
      const { data } = await scaledMark(wm, width, height, g);
      return [{ input: data, gravity: "centre" }];
    }
    if (wm.position === "corner") {
      const { data, info } = await scaledMark(wm, width, height, g);
      const margin = Math.round(short * g.margin);
      return [{ input: data, left: Math.max(0, width - info.width - margin), top: Math.max(0, height - info.height - margin) }];
    }
    // Tiled: the mark at an angle, in a staggered grid. One tile holds two marks (top left and
    // bottom right cells) so the rows alternate when sharp repeats it.
    const mark = await scaledMark(wm, width, height, g);
    const rotated = await Sharp(mark.data).rotate(g.angle, { background: TRANSPARENT }).png().toBuffer({ resolveWithObject: true });
    const cellW = Math.round(rotated.info.width * g.spacingX);
    const cellH = Math.round(rotated.info.height * g.spacingY);
    if (cellW > width || cellH > height) {
      // Too small a photo for even one cell: one mark in the middle, inside the photo (turning it
      // makes it wider and taller)
      if (rotated.info.width <= width && rotated.info.height <= height) return [{ input: rotated.data, gravity: "centre" }];
      const fitted = await Sharp(rotated.data).resize({ width, height, fit: "inside" }).png().toBuffer();
      return [{ input: fitted, gravity: "centre" }];
    }
    const offsetX = Math.round((cellW - rotated.info.width) / 2);
    const offsetY = Math.round((cellH - rotated.info.height) / 2);
    let tile = await Sharp({ create: { width: cellW * 2, height: cellH * 2, channels: 4, background: TRANSPARENT } })
      .composite([
        { input: rotated.data, left: offsetX, top: offsetY },
        { input: rotated.data, left: cellW + offsetX, top: cellH + offsetY },
      ])
      .png()
      .toBuffer();
    // A large mark: the two-mark tile can be bigger than the photo, which then shows its top left
    // (as the dashboard's preview does, a CSS background tile)
    if (cellW * 2 > width || cellH * 2 > height) {
      tile = await Sharp(tile).extract({ left: 0, top: 0, width: Math.min(cellW * 2, width), height: Math.min(cellH * 2, height) }).png().toBuffer();
    }
    return [{ input: tile, tile: true, gravity: "northwest" }];
  }, 40);
}

// Where to look for an original, in order. Gallery photos with today's keys: R2 first (most are
// there), then S3. Everything else — branding, video thumbnails, and gallery photos uploaded before
// mid-2025 under older keys (photos/..., photos/collections/...), which move to R2 too — S3 first,
// then R2. Resolves { body, contentType, source }, or null when none of them has it.
async function fetchOriginal(key) {
  const r2Sources = [];
  if (R2_CONFIG_PARAMETER) {
    // One source per R2 bucket; the credentials are read (once) when the first is tried
    const r2 = await getR2Source().catch((err) => err);
    if (r2 instanceof Error) r2Sources.push({ name: "R2", get: async () => { throw r2; } });
    else for (const bucket of r2.buckets) r2Sources.push({ name: `R2 ${bucket}`, get: async () => ({ client: r2.client, bucket }) });
  }
  const s3Sources = [{ name: "S3", get: async () => ({ client: s3Client, bucket: S3_ORIGINAL_IMAGE_BUCKET }) }];
  if (process.env.secondaryBucketName) {
    s3Sources.push({ name: "secondary S3", get: async () => ({ client: s3Client, bucket: process.env.secondaryBucketName }) });
  }
  const sources = GALLERY_PHOTO_KEY.test(key) ? [...r2Sources, ...s3Sources] : [...s3Sources, ...r2Sources];

  let unavailable = null; // a store we couldn't ask — "not found" would then be a guess
  for (const source of sources) {
    try {
      const { client, bucket } = await source.get();
      const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      console.log(`Got ${key} from ${source.name}`);
      return { body: out.Body.transformToByteArray(), contentType: out.ContentType, source: source.name };
    } catch (err) {
      if (isNotFound(err)) continue;
      console.log(`Couldn't read ${key} from ${source.name}`, err);
      unavailable = err;
    }
  }
  if (unavailable) throw unavailable;
  return null;
}

exports.handler = async (event) => {
  // Validate if this is a GET request
  if (
    !event.requestContext ||
    !event.requestContext.http ||
    !(event.requestContext.http.method === "GET")
  )
    return sendError(400, "Only GET method is supported", event);
  // An example of expected path is (Lenslyst: ops may end in nowm=1, see url-rewrite) /images/rio/1.jpeg/format=auto,width=100 or /images/rio/1.jpeg/original where /images/rio/1.jpeg is the path of the original image
  var imagePathArray = event.requestContext.http.path.split("/");
  // get the requested image operations
  var operationsPrefix = imagePathArray.pop();
  // get the original image path images/rio/1.jpg
  imagePathArray.shift();
  var originalImagePath = imagePathArray.join("/");

  // the requested operations
  const operationsJSON = Object.fromEntries(
    operationsPrefix.split(",").map((operation) => operation.split("="))
  );

  // Watermarked gallery? Decided before anything is rendered; when it can't be told, nothing is
  let watermark = null;
  if (!operationsJSON["nowm"]) {
    try {
      watermark = await watermarkFor(originalImagePath);
    } catch (error) {
      return sendError(503, "Could not check the watermark", error);
    }
  }

  var startTime = performance.now();
  // The master when there is one and it's big enough, otherwise the original
  let originalImageBody;
  let contentType;
  let source = "original";
  const master = fitsMaster(operationsJSON) ? await readMaster(originalImagePath) : null;
  if (master) {
    originalImageBody = master.body;
    contentType = master.contentType;
    source = "master";
  } else {
    try {
      const original = await fetchOriginal(originalImagePath);
      if (!original) return sendError(404, "The requested image does not exist", originalImagePath);
      originalImageBody = await original.body;
      contentType = original.contentType;
    } catch (error) {
      return sendError(500, "Error downloading original image", error);
    }
    // A camera RAW: from here on its embedded JPEG is the original (rawPreview). The master saved
    // from it below means the RAW itself, often 25-60 MB, is downloaded about once per photo.
    if (isRawKey(originalImagePath)) {
      let preview = null;
      try {
        preview = await rawPreview(Sharp, originalImageBody);
      } catch (error) {
        logError("Could not read the RAW preview", error);
      }
      if (!preview) return sendError(415, "No preview in this RAW file", originalImagePath);
      originalImageBody = preview;
      contentType = "image/jpeg";
    }
  }
  let transformedImage;
  let imageMetadata;
  try {
    transformedImage = Sharp(originalImageBody, {
      failOn: "none",
      // A watermarked photo is one still frame: the mark goes over a single picture
      animated: !watermark,
    });
    // Get image orientation to rotate if needed
    imageMetadata = await transformedImage.metadata();
  } catch (error) {
    // Not an image sharp can read. It may still be a RAW whose key lost its extension (older
    // uploads): try its embedded JPEG once. Otherwise (a truncated upload, an unknown format) a
    // handled error, not a crash.
    const preview = source === "original" && !isRawKey(originalImagePath) ? await rawPreview(Sharp, originalImageBody).catch(() => null) : null;
    if (!preview) return sendError(415, "Unsupported image", error);
    originalImageBody = preview;
    contentType = "image/jpeg";
    try {
      transformedImage = Sharp(originalImageBody, { failOn: "none", animated: false });
      imageMetadata = await transformedImage.metadata();
    } catch (again) {
      return sendError(415, "Unsupported image", again);
    }
  }
  // First resize from an original: save the master alongside, so the next sizes skip the download
  const savingMaster =
    source === "original" && fitsMaster(operationsJSON)
      ? // Always for a RAW, however small its preview: making it again means downloading the RAW
        saveMaster(originalImagePath, transformedImage, imageMetadata, isRawKey(originalImagePath) ? Infinity : originalImageBody.byteLength)
      : null;
  // variable holding the server timing header value
  var timingLog = `img-download;dur=${parseInt(performance.now() - startTime)};desc=${source}`;
  startTime = performance.now();
  try {
    // check if resizing is requested
    var resizingOptions = {};
    if (operationsJSON["width"])
      resizingOptions.width = parseInt(operationsJSON["width"]);
    if (operationsJSON["height"])
      resizingOptions.height = parseInt(operationsJSON["height"]);
    // Never larger than the image itself: an upscale is only a bigger file of the same picture
    if (resizingOptions.width || resizingOptions.height)
      transformedImage = transformedImage.resize({ ...resizingOptions, withoutEnlargement: true });
    // check if rotation is needed
    if (imageMetadata.orientation) transformedImage = transformedImage.rotate();
    // The watermark goes over the finished size: render it, then lay the mark on top
    if (watermark) {
      const { data, info } = await transformedImage.raw().toBuffer({ resolveWithObject: true });
      const overlay = await overlayFor(watermark, info.width, info.height);
      transformedImage = Sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } }).composite(overlay);
      if (!operationsJSON["format"]) {
        // Raw has no format of its own to fall back on
        operationsJSON["format"] = contentType === "image/png" ? "png" : "jpeg";
      }
    }
    // check if formatting is requested
    if (operationsJSON["format"]) {
      var isLossy = false;
      switch (operationsJSON["format"]) {
        case "jpeg":
          contentType = "image/jpeg";
          isLossy = true;
          break;
        case "gif":
          contentType = "image/gif";
          break;
        case "webp":
          contentType = "image/webp";
          isLossy = true;
          break;
        case "png":
          contentType = "image/png";
          break;
        case "avif":
          contentType = "image/avif";
          isLossy = true;
          break;
        default:
          contentType = "image/jpeg";
          isLossy = true;
      }
      const formatOptions = {};
      if (operationsJSON["quality"] && isLossy) formatOptions.quality = parseInt(operationsJSON["quality"]);
      // Lenslyst: AVIF at sharp's default effort (4) took 1.7 s at 1200px and 4.6 s at 1600px here;
      // effort 2 is ~8x faster for about the same size and quality
      if (operationsJSON["format"] === "avif") formatOptions.effort = 2;
      transformedImage = transformedImage.toFormat(operationsJSON["format"], formatOptions);
    } else {
      /// If not format is precised, Sharp converts svg to png by default https://github.com/aws-samples/image-optimization/issues/48
      if (contentType === "image/svg+xml") contentType = "image/png";
    }
    transformedImage = await transformedImage.toBuffer();
    // The master finishes before the response (the container may freeze right after)
    if (savingMaster) await savingMaster;
  } catch (error) {
    return sendError(500, "error transforming image", error);
  }
  timingLog =
    timingLog + ",img-transform;dur=" + parseInt(performance.now() - startTime);

  // handle gracefully generated images bigger than a specified limit (e.g. Lambda output object limit)
  const imageTooBig = Buffer.byteLength(transformedImage) > MAX_IMAGE_SIZE;

  // upload transformed image back to S3 if required in the architecture
  if (S3_TRANSFORMED_IMAGE_BUCKET) {
    startTime = performance.now();
    try {
      const putImageCommand = new PutObjectCommand({
        Body: transformedImage,
        Bucket: S3_TRANSFORMED_IMAGE_BUCKET,
        Key: originalImagePath + "/" + operationsPrefix,
        ContentType: contentType,
        CacheControl: TRANSFORMED_IMAGE_CACHE_TTL,
      });
      await s3Client.send(putImageCommand);
      timingLog =
        timingLog +
        ",img-upload;dur=" +
        parseInt(performance.now() - startTime);
      // If the generated image file is too big, send a redirection to the generated image on S3, instead of serving it synchronously from Lambda.
      if (imageTooBig) {
        return {
          statusCode: 302,
          headers: {
            Location:
              "/" +
              originalImagePath +
              "?" +
              operationsPrefix.replace(/,/g, "&"),
            "Cache-Control": "private,no-store",
            "Server-Timing": timingLog,
          },
        };
      }
    } catch (error) {
      logError("Could not upload transformed image to S3", error);
    }
  }

  // Return error if the image is too big and a redirection to the generated image was not possible, else return transformed image
  if (imageTooBig) {
    return sendError(403, "Requested transformed image is too big", "");
  } else
    return {
      statusCode: 200,
      body: transformedImage.toString("base64"),
      isBase64Encoded: true,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": TRANSFORMED_IMAGE_CACHE_TTL,
        "Server-Timing": timingLog,
      },
    };
};

function sendError(statusCode, body, error) {
  logError(body, error);
  return { statusCode, body };
}

function logError(body, error) {
  console.log("APPLICATION ERROR", body);
  console.log(error);
}
