/** Compare opaque Chromium bitmaps at device scale 1. Each pixel is BGRA. */
function comparePixels(expected, actual, tolerance = 24) {
  if (!expected.length || expected.length !== actual.length || actual.length % 4) {
    throw new Error("Bitmap sizes differ or are invalid");
  }
  const diff = Buffer.alloc(actual.length);
  let changed = 0;
  for (let i = 0; i < actual.length; i += 4) {
    const delta = Math.max(
      Math.abs(expected[i] - actual[i]),
      Math.abs(expected[i + 1] - actual[i + 1]),
      Math.abs(expected[i + 2] - actual[i + 2]),
    );
    if (delta > tolerance) {
      changed++;
      diff[i] = 125;
      diff[i + 2] = 255;
    } else {
      const shade = Math.round(actual[i + 1] * 0.24 + 175);
      diff[i] = diff[i + 1] = diff[i + 2] = shade;
    }
    diff[i + 3] = 255;
  }
  return { changed, ratio: changed / (actual.length / 4), diff };
}

module.exports = { comparePixels };
