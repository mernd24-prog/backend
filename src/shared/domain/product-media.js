// Public media URLs only: do not expose the rest of the variant/product record.
function productImagesFromProduct(product = {}, variant = null) {
  const images = [];
  const seen = new Set();
  const add = (value) => {
    if (Array.isArray(value)) return value.forEach(add);
    if (typeof value === "string") {
      const url = value.trim();
      if (url && !seen.has(url)) { seen.add(url); images.push(url); }
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const key of ["url", "imageURL", "imageUrl", "secure_url", "src", "thumbnail", "thumbnailUrl", "displayUrl", "path"]) {
      if (typeof value[key] === "string" && value[key].trim()) { add(value[key]); return; }
    }
    add(value.image || value.file || value.media);
  };
  add([
    variant?.image, variant?.images,
    product.thumbnail, product.thumbnailUrl, product.image, product.imageUrl,
    product.images, product.commonImages, product.imageUrls, product.media?.images,
    product.gallery, product.variants?.map((item) => [item?.image, item?.images]),
  ]);
  return images;
}

module.exports = { productImagesFromProduct };
