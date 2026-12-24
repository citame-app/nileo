-- Every other amount (sales, products, passes) defaults to euros; new services now match.
ALTER TABLE service ALTER COLUMN currency SET DEFAULT 'EUR';
