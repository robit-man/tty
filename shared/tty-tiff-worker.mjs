import * as UTIF from 'utif2';

let bytes, pages;
self.onmessage = ({data}) => {
  try {
    if (data.type === 'open') {
      bytes = data.bytes;
      pages = UTIF.decode(bytes).filter(page => page.t256?.[0] && page.t257?.[0]);
      if (!pages.length) throw new Error('This TIFF contains no images.');
      self.postMessage({count:pages.length});
      return;
    }
    const page = pages[data.index - 1];
    const width = page.t256[0], height = page.t257[0];
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 ||
        width > 16384 || height > 16384 || width * height > 32_000_000) {
      throw new Error('This TIFF page is too large to decode in the preview.');
    }
    try {
      UTIF.decodeImage(bytes, page, pages);
      const pixels = UTIF.toRGBA8(page);
      self.postMessage({width:page.width, height:page.height, pixels}, [pixels.buffer]);
    } finally {
      delete page.data;
    }
  } catch (error) {
    self.postMessage({error:error.message || 'The TIFF image could not be decoded.'});
  }
};
