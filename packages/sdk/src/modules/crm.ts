import { ApiClient } from '../client';

export interface Supplier {
  id: string;
  slug: string;
  name: string;
  contact_name?: string;
  email?: string;
  phone?: string;
  address?: string;
  import_mapping?: string;
  status?: 'active' | 'inactive' | 'archived';
  created_at?: string;
}

export interface ListSuppliersResponse {
  success: boolean;
  data: Supplier[];
  hasNextPage: boolean;
  error?: string;
}

export interface CreateSupplierResponse {
  success: boolean;
  data: Supplier;
  error?: string;
}

export interface CheckSlugResponse {
  success: boolean;
  slug?: string;
  error?: string;
}

export interface SupplierStatsResponse {
  success: boolean;
  data: {
    total?: number;
    status_active?: number;
    status_inactive?: number;
    status_archived?: number;
    [key: string]: number | undefined;
  };
  error?: string;
}

export interface Vendor {
  id: string;
  slug: string;
  name: string;
  description?: string;
  logo_url?: string;
  website?: string;
  seo_title?: string;
  seo_description?: string;
  status?: 'active' | 'inactive' | 'archived';
  created_at?: string;
}

export interface ListVendorsResponse {
  success: boolean;
  data: Vendor[];
  hasNextPage: boolean;
  error?: string;
}

export interface CreateVendorResponse {
  success: boolean;
  data: Vendor;
  error?: string;
}

export interface VendorStatsResponse {
  success: boolean;
  data: {
    total?: number;
    status_active?: number;
    status_inactive?: number;
    status_archived?: number;
    [key: string]: number | undefined;
  };
  error?: string;
}

export interface Product {
  id: string;
  ref_id?: string;
  slug: string;
  channel_id: string;
  title: string;
  short_desc?: string;
  body_html?: string;
  seo_title?: string;
  seo_description?: string;
  vendor_id?: string;
  vendor_name?: string;
  product_type?: string;
  status?: 'active' | 'draft' | 'archived';
  inventory_status?: 'in_stock' | 'out_of_stock';
  tags?: string | string[];
  platform_raw_data?: string;
  created_at?: string;
  updated_at?: string;
  price?: number;
  compare_at_price?: number;
  cost_price?: number;
  sku?: string;
  barcode?: string;
  inventory_quantity?: number;
  images?: string[];
  video_url?: string;
  channels?: string[];
  display_flags?: {
    is_visible?: boolean;
    is_recommended?: boolean;
    is_bestseller?: boolean;
    is_flashsale?: boolean;
  };
  collections?: string[];
  attributes?: { key: string; value: string }[];
  gifts?: { title: string; value: string }[];
}

export interface ProductStatsResponse {
  success: boolean;
  data: {
    total?: number;
    status_active?: number;
    status_draft?: number;
    status_archived?: number;
    [key: string]: number | undefined;
  };
  error?: string;
}

export interface ListProductsResponse {
  success: boolean;
  data: Product[];
  hasNextPage: boolean;
  error?: string;
}

export interface CreateProductResponse {
  success: boolean;
  data: Product;
  error?: string;
}

export interface ProductType {
  id: string;
  name: string;
  slug?: string;
  description?: string;
  status?: string;
  created_at?: string;
}

export interface ListProductTypesResponse {
  success: boolean;
  data: ProductType[];
  hasNextPage: boolean;
  error?: string;
}

export interface CreateProductTypeResponse {
  success: boolean;
  data: ProductType;
  error?: string;
}

/**
 * Legacy CRM API client module retained for backward compatibility with
 * existing CRM App consumers.
 *
 * @deprecated CRM is decoupling into an independent WebbiOS App with its own
 * API contracts. Prefer app-scoped gateway calls for new integrations.
 */
export class CrmModule {
  constructor(private client: ApiClient) {}

  public suppliers = {
    list: async (params?: { search?: string; limit?: number; offset?: number; status?: 'active' | 'archived' | 'all' }): Promise<ListSuppliersResponse> => {
      const query = new URLSearchParams();
      if (params?.search) query.append('search', params.search);
      if (params?.limit) query.append('limit', params.limit.toString());
      if (params?.offset) query.append('offset', params.offset.toString());
      if (params?.status) query.append('status', params.status);
      
      const queryString = query.toString() ? `?${query.toString()}` : '';
      return this.client.get(`/crm/suppliers${queryString}`);
    },
    
    create: async (data: Partial<Supplier>): Promise<CreateSupplierResponse> => {
      return this.client.post('/crm/suppliers', data);
    },
    
    update: async (id: string, data: Partial<Supplier>): Promise<CreateSupplierResponse> => {
      return this.client.put(`/crm/suppliers/${id}`, data);
    },

    delete: async (ids: string[]): Promise<{ success: boolean; error?: string }> => {
      return this.client.delete('/crm/suppliers', { body: JSON.stringify({ ids }) });
    },

    restore: async (ids: string[]): Promise<{ success: boolean; error?: string }> => {
      return this.client.post('/crm/suppliers/restore', { ids });
    },

    checkSlug: async (name: string, slug?: string, excludeId?: string): Promise<CheckSlugResponse> => {
      return this.client.post('/crm/suppliers/check-slug', { name, slug, excludeId });
    },

    stats: async (): Promise<SupplierStatsResponse> => {
      return this.client.get('/crm/suppliers/stats');
    }
  };

  public vendors = {
    list: async (params?: { search?: string; limit?: number; offset?: number; status?: 'active' | 'archived' | 'all' }): Promise<ListVendorsResponse> => {
      const query = new URLSearchParams();
      if (params?.search) query.append('search', params.search);
      if (params?.limit) query.append('limit', params.limit.toString());
      if (params?.offset) query.append('offset', params.offset.toString());
      if (params?.status) query.append('status', params.status);
      
      const queryString = query.toString() ? `?${query.toString()}` : '';
      return this.client.get(`/crm/vendors${queryString}`);
    },
    
    create: async (data: Partial<Vendor>): Promise<CreateVendorResponse> => {
      return this.client.post('/crm/vendors', data);
    },
    
    update: async (id: string, data: Partial<Vendor>): Promise<CreateVendorResponse> => {
      return this.client.put(`/crm/vendors/${id}`, data);
    },

    delete: async (ids: string[]): Promise<{ success: boolean; error?: string }> => {
      return this.client.delete('/crm/vendors', { body: JSON.stringify({ ids }) });
    },

    restore: async (ids: string[]): Promise<{ success: boolean; error?: string }> => {
      return this.client.post('/crm/vendors/restore', { ids });
    },

    checkSlug: async (name: string, slug?: string, excludeId?: string): Promise<CheckSlugResponse> => {
      return this.client.post('/crm/vendors/check-slug', { name, slug, excludeId });
    },

    stats: async (): Promise<VendorStatsResponse> => {
      return this.client.get('/crm/vendors/stats');
    }
  };

  public products = {
    list: async (params?: { search?: string; limit?: number; offset?: number; status?: 'active' | 'draft' | 'archived' | 'all'; vendorId?: string; productType?: string; stockStatus?: 'in_stock' | 'out_of_stock' | 'all' }): Promise<ListProductsResponse> => {
      const query = new URLSearchParams();
      if (params?.search) query.append('search', params.search);
      if (params?.limit) query.append('limit', params.limit.toString());
      if (params?.offset) query.append('offset', params.offset.toString());
      if (params?.status) query.append('status', params.status);
      if (params?.vendorId) query.append('vendorId', params.vendorId);
      if (params?.productType) query.append('productType', params.productType);
      if (params?.stockStatus) query.append('stockStatus', params.stockStatus);
      
      const queryString = query.toString() ? `?${query.toString()}` : '';
      return this.client.get(`/crm/products${queryString}`);
    },
    
    create: async (data: any): Promise<CreateProductResponse> => {
      return this.client.post('/crm/products', data);
    },
    
    update: async (id: string, data: any): Promise<CreateProductResponse> => {
      return this.client.put(`/crm/products/${id}`, data);
    },
 
    delete: async (ids: string[]): Promise<{ success: boolean; error?: string }> => {
      return this.client.delete('/crm/products', { body: JSON.stringify({ ids }) });
    },
 
    restore: async (ids: string[]): Promise<{ success: boolean; error?: string }> => {
      return this.client.post('/crm/products/restore', { ids });
    },
 
    checkSlug: async (name: string, slug?: string, excludeId?: string): Promise<CheckSlugResponse> => {
      return this.client.post('/crm/products/check-slug', { name, slug, excludeId });
    },

    stats: async (): Promise<ProductStatsResponse> => {
      return this.client.get('/crm/products/stats');
    }
  };

  public productTypes = {
    list: async (params?: { search?: string; limit?: number; offset?: number; status?: string }): Promise<ListProductTypesResponse> => {
      const query = new URLSearchParams();
      if (params?.search) query.append('search', params.search);
      if (params?.limit) query.append('limit', params.limit.toString());
      if (params?.offset) query.append('offset', params.offset.toString());
      if (params?.status) query.append('status', params.status);
      const queryString = query.toString() ? `?${query.toString()}` : '';
      return this.client.get(`/crm/product-types${queryString}`);
    },
    getById: async (id: string): Promise<{ success: boolean; data?: any; error?: string }> => {
      return this.client.get(`/crm/product-types/${id}`);
    },
    create: async (data: { name: string; slug?: string; description?: string; default_attributes?: string[] }): Promise<CreateProductTypeResponse> => {
      return this.client.post('/crm/product-types', data);
    },
    update: async (id: string, data: { name: string; slug?: string; description?: string; default_attributes?: string[] }): Promise<{ success: boolean; data?: any; error?: string }> => {
      return this.client.put(`/crm/product-types/${id}`, data);
    },
    delete: async (ids: string | string[]): Promise<{ success: boolean; message?: string; error?: string }> => {
      const idArray = Array.isArray(ids) ? ids : [ids];
      return this.client.delete('/crm/product-types', { body: JSON.stringify({ ids: idArray }) });
    },
    restore: async (ids: string[]): Promise<{ success: boolean; message?: string; error?: string }> => {
      return this.client.post('/crm/product-types/restore', { ids });
    },
    stats: async (): Promise<{ success: boolean; data: { total?: number; status_active?: number; status_archived?: number }; error?: string }> => {
      return this.client.get('/crm/product-types/stats');
    }
  };

  public collections = {
    list: async (params?: { search?: string; limit?: number; offset?: number; status?: string }): Promise<{ success: boolean; data: any[]; hasNextPage?: boolean; error?: string }> => {
      const query = new URLSearchParams();
      if (params?.search) query.append('search', params.search);
      if (params?.limit) query.append('limit', params.limit.toString());
      if (params?.offset) query.append('offset', params.offset.toString());
      if (params?.status) query.append('status', params.status);
      const queryString = query.toString() ? `?${query.toString()}` : '';
      return this.client.get(`/crm/collections${queryString}`);
    },
    getById: async (id: string): Promise<{ success: boolean; data?: any; error?: string }> => {
      return this.client.get(`/crm/collections/${id}`);
    },
    create: async (data: any): Promise<{ success: boolean; data: any; error?: string }> => {
      return this.client.post('/crm/collections', data);
    },
    update: async (id: string, data: any): Promise<{ success: boolean; data: any; error?: string }> => {
      return this.client.put(`/crm/collections/${id}`, data);
    },
    delete: async (ids: string | string[]): Promise<{ success: boolean; message?: string; error?: string }> => {
      const idArray = Array.isArray(ids) ? ids : [ids];
      return this.client.delete('/crm/collections', { body: JSON.stringify({ ids: idArray }) });
    },
    restore: async (ids: string[]): Promise<{ success: boolean; message?: string; error?: string }> => {
      return this.client.post('/crm/collections/restore', { ids });
    },
    stats: async (): Promise<{ success: boolean; data: { total?: number; status_active?: number; status_archived?: number }; error?: string }> => {
      return this.client.get('/crm/collections/stats');
    }
  };

  public attributes = {
    list: async (params?: { search?: string; limit?: number; offset?: number; status?: string }): Promise<{ success: boolean; data: any[]; hasNextPage?: boolean; error?: string }> => {
      const query = new URLSearchParams();
      if (params?.search) query.append('search', params.search);
      if (params?.limit) query.append('limit', params.limit.toString());
      if (params?.offset) query.append('offset', params.offset.toString());
      if (params?.status) query.append('status', params.status);
      const queryString = query.toString() ? `?${query.toString()}` : '';
      return this.client.get(`/crm/attributes${queryString}`);
    },
    create: async (data: { name: string; code?: string }): Promise<{ success: boolean; data: any; error?: string }> => {
      return this.client.post('/crm/attributes', data);
    },
    update: async (id: string, data: { name: string; code?: string }): Promise<{ success: boolean; data: any; error?: string }> => {
      return this.client.put(`/crm/attributes/${id}`, data);
    },
    delete: async (ids: string | string[]): Promise<{ success: boolean; message?: string; error?: string }> => {
      const idArray = Array.isArray(ids) ? ids : [ids];
      return this.client.delete('/crm/attributes', { body: JSON.stringify({ ids: idArray }) });
    },
    restore: async (ids: string[]): Promise<{ success: boolean; message?: string; error?: string }> => {
      return this.client.post('/crm/attributes/restore', { ids });
    },
    stats: async (): Promise<{ success: boolean; data: { total?: number; status_active?: number; status_archived?: number }; error?: string }> => {
      return this.client.get('/crm/attributes/stats');
    }
  };

  public customers = {
    list: async (params?: { search?: string; limit?: number; offset?: number; status?: string }): Promise<{ success: boolean; data: any[]; hasNextPage?: boolean; error?: string }> => {
      const query = new URLSearchParams();
      if (params?.search) query.append('search', params.search);
      if (params?.limit) query.append('limit', params.limit.toString());
      if (params?.offset) query.append('offset', params.offset.toString());
      if (params?.status) query.append('status', params.status);
      const queryString = query.toString() ? `?${query.toString()}` : '';
      return this.client.get(`/crm/customers${queryString}`);
    },
    getById: async (id: string): Promise<{ success: boolean; data?: any; error?: string }> => {
      return this.client.get(`/crm/customers/${id}`);
    },
    create: async (data: any): Promise<{ success: boolean; data: any; error?: string }> => {
      return this.client.post('/crm/customers', data);
    },
    update: async (id: string, data: any): Promise<{ success: boolean; data: any; error?: string }> => {
      return this.client.put(`/crm/customers/${id}`, data);
    },
    delete: async (ids: string | string[]): Promise<{ success: boolean; message?: string; error?: string }> => {
      const idArray = Array.isArray(ids) ? ids : [ids];
      return this.client.delete('/crm/customers', { body: JSON.stringify({ ids: idArray }) });
    }
  };

  public orders = {
    list: async (params?: { search?: string; limit?: number; offset?: number; status?: string }): Promise<{ success: boolean; data: any[]; hasNextPage?: boolean; error?: string }> => {
      const query = new URLSearchParams();
      if (params?.search) query.append('search', params.search);
      if (params?.limit) query.append('limit', params.limit.toString());
      if (params?.offset) query.append('offset', params.offset.toString());
      if (params?.status) query.append('status', params.status);
      const queryString = query.toString() ? `?${query.toString()}` : '';
      return this.client.get(`/crm/orders${queryString}`);
    },
    getById: async (id: string): Promise<{ success: boolean; data?: any; error?: string }> => {
      return this.client.get(`/crm/orders/${id}`);
    },
    create: async (data: any): Promise<{ success: boolean; data: any; error?: string }> => {
      return this.client.post('/crm/orders', data);
    },
    update: async (id: string, data: any): Promise<{ success: boolean; data: any; error?: string }> => {
      return this.client.put(`/crm/orders/${id}`, data);
    },
    delete: async (ids: string | string[]): Promise<{ success: boolean; message?: string; error?: string }> => {
      const idArray = Array.isArray(ids) ? ids : [ids];
      return this.client.delete('/crm/orders', { body: JSON.stringify({ ids: idArray }) });
    }
  };

  public shops = {
    list: async (): Promise<{ success: boolean; data: any[]; error?: string }> => {
      return this.client.get('/crm/shops');
    },
    create: async (data: { name: string; slug?: string; website?: string; platform?: string; shop_ref_id?: string; sort_order?: number; status?: string }): Promise<{ success: boolean; data?: any; error?: string }> => {
      return this.client.post('/crm/shops', data);
    },
    update: async (id: string, data: { name?: string; slug?: string; website?: string; platform?: string; shop_ref_id?: string; sort_order?: number; status?: string }): Promise<{ success: boolean; message?: string; error?: string }> => {
      return this.client.put(`/crm/shops/${id}`, data);
    },
    delete: async (ids: string | string[]): Promise<{ success: boolean; message?: string; error?: string }> => {
      const idArray = Array.isArray(ids) ? ids : [ids];
      return this.client.delete('/crm/shops', { body: JSON.stringify({ ids: idArray }) });
    }
  };

  public orderSources = {
    list: async (): Promise<{ success: boolean; data: any[]; error?: string }> => {
      return this.client.get('/crm/order-sources');
    },
    create: async (data: { name: string; code?: string; sort_order?: number }): Promise<{ success: boolean; data?: any; error?: string }> => {
      return this.client.post('/crm/order-sources', data);
    },
    update: async (id: string, data: { name?: string; code?: string; sort_order?: number; status?: string }): Promise<{ success: boolean; message?: string; error?: string }> => {
      return this.client.put(`/crm/order-sources/${id}`, data);
    },
    delete: async (ids: string | string[]): Promise<{ success: boolean; message?: string; error?: string }> => {
      const idArray = Array.isArray(ids) ? ids : [ids];
      return this.client.delete('/crm/order-sources', { body: JSON.stringify({ ids: idArray }) });
    }
  };

  public paymentMethods = {
    list: async (): Promise<{ success: boolean; data: any[]; error?: string }> => {
      return this.client.get('/crm/payment-methods');
    }
  };
}
