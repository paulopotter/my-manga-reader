// Metro 0.80 calls `require('image-size')(input)`, with a Buffer or a file path. Version 2, the only
// one with the infinite-loop fixes, exports an object and takes bytes only. Remove this package (and
// its entry in "resolutions") once React Native brings a Metro that does not depend on image-size 1.
const { readFileSync } = require('fs');
const { imageSize } = require('image-size-v2');

module.exports = input => imageSize(typeof input === 'string' ? readFileSync(input) : input);
