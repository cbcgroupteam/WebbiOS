import { z } from 'zod';

/**
 * Zod validation schema for CRM supplier payloads.
 * Retained under `@webbios/sdk/schemas` for active CRM App compatibility.
 *
 * @deprecated Scheduled to move into the independent CRM App package in a future major release.
 */
export const SupplierSchema = z.object({
  name: z.string().min(2, 'suppliers.validation.nameMin'),
  slug: z.string().min(1, 'suppliers.validation.slugRequired'),
  contact_name: z.string().optional(),
  email: z.string().email('suppliers.validation.emailInvalid').optional().or(z.literal('')),
  phone: z.string().regex(/^\+?[0-9\s-]{9,15}$/, 'suppliers.validation.phoneInvalid').optional().or(z.literal('')),
  address: z.string().optional(),
  import_mapping: z.string().optional(),
});

export type SupplierInput = z.infer<typeof SupplierSchema>;

export const VendorSchema = z.object({
  name: z.string().min(2, 'vendors.validation.nameMin'),
  slug: z.string().optional(),
  description: z.string().optional(),
  logo_url: z.string().optional(),
  website: z.string().optional(),
  seo_title: z.string().optional(),
  seo_description: z.string().optional(),
});

export type VendorInput = z.infer<typeof VendorSchema>;

export const ProductVariantSchema = z.object({
  id: z.string().optional(),
  title: z.string().optional().default('Mặc định'),
  sku: z.string().optional().nullable().or(z.literal('')),
  barcode: z.string().optional().nullable().or(z.literal('')),
  price: z.number().optional().default(0),
  compare_at_price: z.number().optional().nullable(),
  cost_price: z.number().optional().nullable(),
  inventory_quantity: z.number().optional().default(0),
  weight: z.number().optional().default(0),
  weight_unit: z.string().optional().default('g'),
  length: z.number().optional().default(0),
  width: z.number().optional().default(0),
  height: z.number().optional().default(0),
  dimension_unit: z.string().optional().default('mm'),
  images: z.array(z.string()).optional().default([]),
  gifts: z.array(z.any()).optional().default([]),
}).passthrough();

export const VideoMetaSchema = z.object({
  url: z.string(),
  title: z.string().optional().default(''),
  caption: z.string().optional().default(''),
  description: z.string().optional().default(''),
  thumbnail_url: z.string().optional().default(''),
}).passthrough();

export const ProductSchema = z.object({
  title: z.string().min(2, 'products.validation.titleMin'),
  slug: z.string().min(1, 'products.validation.slugRequired'),
  product_type_id: z.string().optional().nullable().or(z.literal('')),
  product_type: z.string().optional().or(z.literal('')),
  vendor_id: z.string().optional().nullable().or(z.literal('')),
  price: z.number().min(0, 'products.validation.priceMin').default(0),
  compare_at_price: z.number().min(0).optional().nullable(),
  cost_price: z.number().min(0).optional().nullable(),
  sku: z.string().optional().nullable().or(z.literal('')),
  barcode: z.string().optional().nullable().or(z.literal('')),
  inventory_quantity: z.number().int().min(0, 'products.validation.inventoryMin').default(0),
  status: z.enum(['active', 'draft', 'archived']).default('active'),
  short_desc: z.string().optional().nullable().or(z.literal('')),
  body_html: z.string().optional().nullable().or(z.literal('')),
  seo_title: z.string().optional().nullable().or(z.literal('')),
  seo_description: z.string().optional().nullable().or(z.literal('')),
  images: z.array(z.string()).optional().default([]),
  video_url: z.string().optional().nullable().or(z.literal('')),
  videos: z.array(z.string()).optional().default([]),
  video_meta: z.array(VideoMetaSchema).optional().default([]),
  channels: z.array(z.string()).optional().default(['default']),
  channel_id: z.string().optional().default('default'),
  display_flags: z.object({
    is_visible: z.boolean().optional().default(true),
    is_recommended: z.boolean().optional().default(false),
    is_bestseller: z.boolean().optional().default(false),
    is_flashsale: z.boolean().optional().default(false),
  }).optional().default({ is_visible: true }),
  collections: z.array(z.any()).optional().default([]),
  tags: z.union([z.array(z.string()), z.string()]).optional().default([]),
  attributes: z.array(z.any()).optional().default([]),
  gifts: z.array(z.any()).optional().default([]),
  variants: z.array(ProductVariantSchema).optional().default([]),
}).passthrough();

export type ProductInput = z.infer<typeof ProductSchema>;

