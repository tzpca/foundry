CREATE INDEX IF NOT EXISTS idx_skus_status_sku
  ON skus(status, sku);
CREATE INDEX IF NOT EXISTS idx_skus_category_status
  ON skus(category_id, status);
CREATE INDEX IF NOT EXISTS idx_xref_part_number
  ON part_cross_references(part_number_normalized, sku_id);
CREATE INDEX IF NOT EXISTS idx_xref_sku
  ON part_cross_references(sku_id, part_number_normalized);
CREATE INDEX IF NOT EXISTS idx_sku_attr_text
  ON sku_attribute_values(attribute_id, value_text, sku_id);
CREATE INDEX IF NOT EXISTS idx_sku_attr_number
  ON sku_attribute_values(attribute_id, value_number_milli, sku_id);
