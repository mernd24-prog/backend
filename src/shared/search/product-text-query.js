function buildProductTextQuery(term) {
  const fields = ['title^4', 'shortDescription^2', 'brand^2', 'category^2', 'description', 'sku^2', 'tags^3', 'color', 'hsnCode', 'productFamilyCode'];
  const raw = String(term || '').trim();
  const normalized = raw.replace(/[^a-z0-9]+/gi, ' ').replace(/\s+/g, ' ').trim();
  const queries = [...new Set([raw, normalized, normalized.replace(/\s+/g, '')].filter(Boolean))];
  return { bool: { should: queries.flatMap((query) => [
    { multi_match: { query, fields, operator: 'and', fuzziness: 'AUTO', prefix_length: 2 } },
    { multi_match: { query, fields, operator: 'and', type: 'bool_prefix' } },
  ]), minimum_should_match: 1 } };
}
module.exports = { buildProductTextQuery };
