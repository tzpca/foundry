CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('distributor_admin', 'distributor_staff', 'buyer')),
  company_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS companies (
  id TEXT PRIMARY KEY,
  account_number TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'inactive')),
  default_payment_terms_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS company_locations (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('branch', 'job_site')),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  address_line1 TEXT NOT NULL,
  address_line2 TEXT,
  city TEXT NOT NULL,
  region TEXT NOT NULL,
  postal_code TEXT NOT NULL,
  country TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'inactive')),
  UNIQUE (company_id, code),
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE TABLE IF NOT EXISTS payment_terms (
  code TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  net_days INTEGER NOT NULL,
  sort_order INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS company_payment_terms (
  company_id TEXT NOT NULL,
  terms_code TEXT NOT NULL,
  PRIMARY KEY (company_id, terms_code),
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (terms_code) REFERENCES payment_terms(code)
);

CREATE TABLE IF NOT EXISTS uoms (
  code TEXT PRIMARY KEY,
  label TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id TEXT,
  FOREIGN KEY (parent_id) REFERENCES categories(id)
);

CREATE TABLE IF NOT EXISTS skus (
  id TEXT PRIMARY KEY,
  sku TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  category_id TEXT,
  manufacturer_name TEXT NOT NULL,
  manufacturer_part_number TEXT NOT NULL,
  base_uom_code TEXT NOT NULL,
  default_sell_uom_code TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'discontinued')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (category_id) REFERENCES categories(id),
  FOREIGN KEY (base_uom_code) REFERENCES uoms(code),
  FOREIGN KEY (default_sell_uom_code) REFERENCES uoms(code)
);

CREATE TABLE IF NOT EXISTS sku_uoms (
  sku_id TEXT NOT NULL,
  uom_code TEXT NOT NULL,
  factor_to_base_milli INTEGER NOT NULL CHECK (factor_to_base_milli > 0),
  sellable INTEGER NOT NULL CHECK (sellable IN (0, 1)),
  min_qty_milli INTEGER NOT NULL,
  qty_increment_milli INTEGER NOT NULL,
  PRIMARY KEY (sku_id, uom_code),
  FOREIGN KEY (sku_id) REFERENCES skus(id),
  FOREIGN KEY (uom_code) REFERENCES uoms(code)
);

CREATE TABLE IF NOT EXISTS attribute_definitions (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  data_type TEXT NOT NULL CHECK (data_type IN ('text', 'number', 'enum')),
  unit TEXT,
  filterable INTEGER NOT NULL CHECK (filterable IN (0, 1)),
  sort_order INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS attribute_options (
  attribute_id TEXT NOT NULL,
  value TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  PRIMARY KEY (attribute_id, value),
  FOREIGN KEY (attribute_id) REFERENCES attribute_definitions(id)
);

CREATE TABLE IF NOT EXISTS sku_attribute_values (
  sku_id TEXT NOT NULL,
  attribute_id TEXT NOT NULL,
  value_text TEXT,
  value_number_milli INTEGER,
  PRIMARY KEY (sku_id, attribute_id),
  FOREIGN KEY (sku_id) REFERENCES skus(id),
  FOREIGN KEY (attribute_id) REFERENCES attribute_definitions(id)
);

CREATE TABLE IF NOT EXISTS part_cross_references (
  id TEXT PRIMARY KEY,
  sku_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('manufacturer', 'distributor', 'customer')),
  company_id TEXT,
  part_number TEXT NOT NULL,
  part_number_normalized TEXT NOT NULL,
  label TEXT,
  FOREIGN KEY (sku_id) REFERENCES skus(id),
  FOREIGN KEY (company_id) REFERENCES companies(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_xref_customer
  ON part_cross_references(kind, company_id, part_number_normalized)
  WHERE kind = 'customer';

CREATE UNIQUE INDEX IF NOT EXISTS idx_xref_other
  ON part_cross_references(kind, part_number_normalized, sku_id)
  WHERE kind != 'customer';

CREATE TABLE IF NOT EXISTS sku_documents (
  id TEXT PRIMARY KEY,
  sku_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('spec_sheet', 'sds', 'cad', 'other')),
  title TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  content_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (sku_id) REFERENCES skus(id)
);

CREATE TABLE IF NOT EXISTS price_lists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('list', 'break', 'contract')),
  company_id TEXT,
  location_id TEXT,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'inactive')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (location_id) REFERENCES company_locations(id)
);

CREATE TABLE IF NOT EXISTS price_list_items (
  id TEXT PRIMARY KEY,
  price_list_id TEXT NOT NULL,
  sku_id TEXT NOT NULL,
  uom_code TEXT NOT NULL,
  min_qty_milli INTEGER NOT NULL CHECK (min_qty_milli >= 1000),
  unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  UNIQUE (price_list_id, sku_id, uom_code, min_qty_milli),
  FOREIGN KEY (price_list_id) REFERENCES price_lists(id),
  FOREIGN KEY (sku_id) REFERENCES skus(id),
  FOREIGN KEY (uom_code) REFERENCES uoms(code)
);

CREATE TABLE IF NOT EXISTS carts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  location_id TEXT,
  submission_token TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (location_id) REFERENCES company_locations(id)
);

CREATE TABLE IF NOT EXISTS cart_lines (
  id TEXT PRIMARY KEY,
  cart_id TEXT NOT NULL,
  sku_id TEXT NOT NULL,
  uom_code TEXT NOT NULL,
  qty_milli INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (cart_id, sku_id, uom_code),
  FOREIGN KEY (cart_id) REFERENCES carts(id),
  FOREIGN KEY (sku_id) REFERENCES skus(id)
);

CREATE TABLE IF NOT EXISTS order_sequences (
  kind TEXT PRIMARY KEY CHECK (kind IN ('order', 'rfq')),
  next_value INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('order', 'rfq')),
  company_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  buyer_user_id TEXT NOT NULL,
  po_number TEXT,
  payment_terms_code TEXT,
  requested_date TEXT,
  notes TEXT,
  status TEXT NOT NULL,
  currency TEXT NOT NULL,
  subtotal_minor INTEGER NOT NULL,
  quoted_total_minor INTEGER,
  quote_valid_until TEXT,
  quote_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL,
  FOREIGN KEY (company_id) REFERENCES companies(id),
  FOREIGN KEY (location_id) REFERENCES company_locations(id),
  FOREIGN KEY (buyer_user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS order_lines (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL,
  sku_id TEXT NOT NULL,
  sku_snapshot TEXT NOT NULL,
  name_snapshot TEXT NOT NULL,
  uom_code TEXT NOT NULL,
  qty_milli INTEGER NOT NULL,
  base_qty_milli INTEGER NOT NULL,
  unit_price_minor INTEGER,
  price_source TEXT,
  price_list_id TEXT,
  line_total_minor INTEGER,
  quoted_unit_price_minor INTEGER,
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (sku_id) REFERENCES skus(id)
);

CREATE TABLE IF NOT EXISTS order_status_events (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  note TEXT,
  actor_user_id TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id)
);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;

CREATE TRIGGER IF NOT EXISTS audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;

CREATE TRIGGER IF NOT EXISTS order_status_events_no_update
BEFORE UPDATE ON order_status_events
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;

CREATE TRIGGER IF NOT EXISTS order_status_events_no_delete
BEFORE DELETE ON order_status_events
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;

INSERT OR IGNORE INTO payment_terms (code, label, net_days, sort_order) VALUES
  ('PREPAID', 'Prepaid', 0, 1),
  ('NET_15', 'Net 15', 15, 2),
  ('NET_30', 'Net 30', 30, 3),
  ('NET_45', 'Net 45', 45, 4),
  ('NET_60', 'Net 60', 60, 5);

INSERT OR IGNORE INTO uoms (code, label) VALUES
  ('EA', 'Each'),
  ('BX', 'Box'),
  ('CS', 'Case'),
  ('PL', 'Pallet'),
  ('LF', 'Linear foot'),
  ('FT', 'Foot'),
  ('LB', 'Pound'),
  ('BG', 'Bag'),
  ('RL', 'Roll'),
  ('SH', 'Sheet');

INSERT OR IGNORE INTO order_sequences (kind, next_value) VALUES
  ('order', 1),
  ('rfq', 1);
