require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');
(async () => {
 try {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  const { ProductModel } = require('../../src/modules/product/models/product.model');
  const products = await ProductModel.find({}).select('_id title status stock reservedStock variants').lean().maxTimeMS(5000);
  const stock = p => ({ stock: Number(p.stock || 0), reserved: Number(p.reservedStock || 0), available: Math.max(0, Number(p.stock || 0) - Number(p.reservedStock || 0)) });
  console.log('Total products:', products.length);
  console.table(products.map(p => ({ id: String(p._id), title: p.title, status: p.status, variants: p.variants?.length || 0, ...stock(p) })));
  const variants = products.flatMap(p => (p.variants || []).map(v => ({ productId: String(p._id), variantId: String(v._id || ''), sku: v.sku, status: v.status, ...stock(v) })));
  if (variants.length) { console.log('Embedded variants — do not add to parent totals:'); console.table(variants); }
 } catch (error) { console.error('Stock check failed:', error.name); process.exitCode = 1; }
 finally { await mongoose.disconnect(); }
})();
