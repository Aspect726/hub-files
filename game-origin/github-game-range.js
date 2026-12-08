// CloudFront otherwise reuses a chunked whole-file response for subsequent range requests.
// Keep byte ranges in a separate cache entry without changing the game or package URL.
function handler(event) {
  var request = event.request;
  var range = request.headers.range;
  delete request.headers['x-hub-byte-range'];
  if (range && /^bytes=\d{0,16}-\d{0,16}$/i.test(range.value)) {
    request.headers['x-hub-byte-range'] = { value: range.value };
  }
  return request;
}
