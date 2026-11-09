// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Lenslyst: the largest size served, the same as the resizer's saved master (MASTER_MAX), so every
// size renders from that and never from the original. Widths and heights also round up to a
// multiple of 8 (all the apps' sizes already are): without both, each of thousands of sizes was
// its own render and cache entry, for anyone to request.
var MAX_DIMENSION = 2560;
function dimension(value) {
    return Math.min(MAX_DIMENSION, Math.ceil(value / 8) * 8);
}

function handler(event) {
    var request = event.request;
    var originalImagePath = request.uri;
    //  validate, process and normalize the requested operations in query parameters
    var normalizedOperations = {};
    if (request.querystring) {
        Object.keys(request.querystring).forEach(operation => {
            switch (operation.toLowerCase()) {
                case 'format': 
                    var SUPPORTED_FORMATS = ['auto', 'jpeg', 'webp', 'avif', 'png', 'svg', 'gif'];
                    if (request.querystring[operation]['value'] && SUPPORTED_FORMATS.includes(request.querystring[operation]['value'].toLowerCase())) {
                        var format = request.querystring[operation]['value'].toLowerCase(); // normalize to lowercase
                        if (format === 'auto') {
                            format = 'jpeg';
                            if (request.headers['accept']) {
                                if (request.headers['accept'].value.includes("avif")) {
                                    format = 'avif';
                                } else if (request.headers['accept'].value.includes("webp")) {
                                    format = 'webp';
                                } 
                            }
                        }
                        normalizedOperations['format'] = format;
                    }
                    break;
                case 'width':
                    if (request.querystring[operation]['value']) {
                        var width = parseInt(request.querystring[operation]['value']);
                        if (!isNaN(width) && (width > 0)) {
                            normalizedOperations['width'] = dimension(width).toString();
                        }
                    }
                    break;
                case 'height':
                    if (request.querystring[operation]['value']) {
                        var height = parseInt(request.querystring[operation]['value']);
                        if (!isNaN(height) && (height > 0)) {
                            normalizedOperations['height'] = dimension(height).toString();
                        }
                    }
                    break;
                case 'quality':
                    if (request.querystring[operation]['value']) {
                        var quality = parseInt(request.querystring[operation]['value']);
                        if (!isNaN(quality) && (quality > 0)) {
                            // Nearest 10: the apps ask for 50 and 70
                            quality = Math.min(100, Math.max(10, Math.round(quality / 10) * 10));
                            normalizedOperations['quality'] = quality.toString();
                        }
                    }
                    break;
                default: break;
            }
        });
    }
    // Lenslyst: never the original. A key with no size asked for used to come back at full
    // resolution, which got round "downloads off", the download password and "Web size" for anyone
    // holding a photo's key. Every app asks for a width; anything else gets the largest web size.
    if (!normalizedOperations.width && !normalizedOperations.height) {
        normalizedOperations['width'] = MAX_DIMENSION.toString();
    }
    // put them in order
    var normalizedOperationsArray = [];
    if (normalizedOperations.format) normalizedOperationsArray.push('format='+normalizedOperations.format);
    if (normalizedOperations.quality) normalizedOperationsArray.push('quality='+normalizedOperations.quality);
    if (normalizedOperations.width) normalizedOperationsArray.push('width='+normalizedOperations.width);
    if (normalizedOperations.height) normalizedOperationsArray.push('height='+normalizedOperations.height);
    request.uri = originalImagePath + '/' + normalizedOperationsArray.join(',');
    // remove query strings
    request['querystring'] = {};
    return request;
}
