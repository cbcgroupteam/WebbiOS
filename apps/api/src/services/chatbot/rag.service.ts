/**
 * RAG Service (Retrieval-Augmented Generation)
 * 
 * Handles retrieving relevant context from Cloudflare Vectorize based on user queries.
 * Uses the WebbiOS Core AI Engine to generate embeddings for the query.
 */

import { AiService } from '../ai/ai.service';
import { eq, inArray } from 'drizzle-orm';
import { wbChatbotKnowledge, wbRagData } from '@webbios/db/src/schema';

type DrizzleD1 = ReturnType<typeof import('../../db').getDb>;

// Type for Cloudflare Vectorize Index
interface VectorizeIndex {
  query(vector: number[], options?: { topK?: number; filter?: Record<string, unknown> }): Promise<any>;
}

export class RagService {
  constructor(
    private readonly db: DrizzleD1,
    private readonly aiService: AiService,
    private readonly vectorizeIndex?: VectorizeIndex
  ) {}

  /**
   * Retrieve relevant context for a user's query with RBAC dynamic filtering.
   */
  async retrieveContext(
    botId: string, 
    query: string, 
    userPermissions: string[] = [], 
    userId?: string, 
    topK: number = 3
  ): Promise<string> {
    if (!this.vectorizeIndex) {
      console.warn('Vectorize index not bound. RAG retrieval skipped.');
      return '';
    }

    try {
      // 1. Generate embedding using the EXACT SAME model as the indexer (rag-sync.ts)
      const RAG_EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5';
      const embedResponse = await this.aiService.embedViaCloudflareBinding(RAG_EMBEDDING_MODEL, [query]);
      const queryVector = embedResponse.embeddings[0];

      if (!queryVector) return '';

      // 2. Search Vectorize Index directly using FLAT filters (Vectorize doesn't support $or/$and)
      const searchPromises: Promise<any>[] = [];

      // WIKI Rules
      // Query 1: Wiki Public
      searchPromises.push(this.vectorizeIndex.query(queryVector, {
        topK, filter: { sourceType: "wiki", visibility: "public" }
      }));
      
      // Query 2: Wiki Internal (if permitted)
      if (userPermissions.includes('wiki:read') || userPermissions.includes('wiki:full')) {
        searchPromises.push(this.vectorizeIndex.query(queryVector, {
          topK, filter: { sourceType: "wiki", visibility: "internal" }
        }));
        
        // Query 3: Wiki Private (if permitted)
        if (userId) {
          searchPromises.push(this.vectorizeIndex.query(queryVector, {
            topK, filter: { sourceType: "wiki", visibility: "private", authorId: userId }
          }));
        }
      }

      // CRM Rules
      if (userPermissions.includes('crm:read') || userPermissions.includes('crm:full')) {
        searchPromises.push(this.vectorizeIndex.query(queryVector, {
          topK, filter: { sourceType: "crm" }
        }));
      }

      // PM Rules
      if (userPermissions.includes('pm:read') || userPermissions.includes('pm:full')) {
        searchPromises.push(this.vectorizeIndex.query(queryVector, {
          topK, filter: { sourceType: "pm" }
        }));
      }

      // Execute all queries in parallel
      const results = await Promise.allSettled(searchPromises);
      
      // Merge matches and deduplicate
      const allMatches = new Map<string, number>();
      for (const res of results) {
        if (res.status === 'fulfilled' && res.value?.matches) {
          for (const m of res.value.matches) {
            if (m.score > 0.6) {
              const existingScore = allMatches.get(m.id) || 0;
              if (m.score > existingScore) {
                allMatches.set(m.id, m.score);
              }
            }
          }
        }
      }

      // Sort by score descending and take topK overall
      const sortedMatchIds = Array.from(allMatches.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, topK)
        .map(entry => entry[0]);

      if (sortedMatchIds.length === 0) return '';

      // 3. Extract text from wbRagData
      const ragRecords = await this.db
        .select()
        .from(wbRagData)
        .where(inArray(wbRagData.id, sortedMatchIds))
        .all();

      const contextChunks = ragRecords.map(r => r.content);

      return contextChunks.join('\n\n');
    } catch (error) {
      console.error('RAG Retrieval Error:', error);
      return ''; // Graceful degradation
    }
  }
}
