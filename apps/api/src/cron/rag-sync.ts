import { Env } from '../bindings';
import { getDb } from '../db';
import { wbRagData, wbSettings, wbCronJobs } from '@webbios/db/src/schema';
import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';
import { eq, sql, isNull } from 'drizzle-orm';
import { ulid } from 'ulid';

// Define the wiki table locally for querying
const wikiDocuments = sqliteTable('wiki_documents', {
  id: text('id').primaryKey(),
  languageCode: text('language_code'),
  visibility: text('visibility'),
  status: text('status'),
  slug: text('slug'),
  contentJson: text('content_json'),
  contentText: text('content_text'),
  contentHtml: text('content_html'),
  embeddingStatus: text('embedding_status').notNull().default('pending'),
  lastEmbeddedAt: text('last_embedded_at'),
  updatedAt: text('updated_at').notNull(),
  enableAi: integer('enable_ai', { mode: 'boolean' }).notNull().default(true),
});

function stripHtml(html: string): string {
  if (!html) return '';
  return html.replace(/<[^>]*>?/gm, ' ').replace(/\s+/g, ' ').trim();
}

function chunkText(text: string, chunkSize = 1000, overlap = 100): string[] {
  if (!text) return [];
  const words = text.split(/\s+/);
  const chunks: string[] = [];
  let currentChunk: string[] = [];
  let currentLength = 0;

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (currentLength + word.length > chunkSize && currentChunk.length > 0) {
      chunks.push(currentChunk.join(' '));
      // Overlap: keep last few words
      const overlapWords = currentChunk.slice(-Math.floor(overlap / 5)); // approximate overlap by words
      currentChunk = [...overlapWords, word];
      currentLength = currentChunk.join(' ').length;
    } else {
      currentChunk.push(word);
      currentLength += word.length + 1;
    }
  }
  if (currentChunk.length > 0) {
    chunks.push(currentChunk.join(' '));
  }
  return chunks;
}

async function semanticChunkText(textContent: string, env: Env, db: any): Promise<string[]> {
  try {
    const geminiKeyRecord = await db.select().from(wbSettings).where(eq(wbSettings.key, 'ai.geminiKey')).limit(1);
    const geminiKey = geminiKeyRecord[0]?.value;

    const prompt = `Bạn là một hệ thống phân tích văn bản. Hãy chia bài viết sau thành các đoạn văn bản (chunks) độc lập về mặt ngữ nghĩa. 
Nếu bài viết chỉ nói về một chủ đề duy nhất, hãy trả về 1 đoạn duy nhất là toàn bộ nội dung.
Chỉ trả về định dạng mảng JSON các chuỗi (string array) hợp lệ. KHÔNG giải thích, KHÔNG dùng markdown.

Bài viết:
${textContent}`;

    if (geminiKey) {
      // Use Gemini for long context
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${geminiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.1 }
        })
      });
      const data = await res.json() as any;
      const output = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (output) {
        return JSON.parse(output.trim().replace(/^```json/i, '').replace(/```$/i, ''));
      }
    } else if (env.AI) {
      // Use Llama 3
      if (textContent.length > 20000) { // Rough estimation for 8k tokens limit
         return chunkText(textContent, 1000, 100);
      }
      const res = await env.AI.run('@cf/meta/llama-3.1-8b-instruct-fp8', {
        messages: [{ role: 'user', content: prompt }]
      }) as any;
      if (res && res.response) {
        return JSON.parse(res.response.trim().replace(/^```json/i, '').replace(/```$/i, ''));
      }
    }
  } catch (err) {
    console.error('[Semantic Chunking Error]', err);
  }

  // Fallback to naive chunking if AI fails
  return chunkText(textContent, 1000, 100);
}

async function processCreateChunks(env: Env, db: any, source: string) {
  if (source === 'wiki') {
    const pendingDocs = await db.select()
      .from(wikiDocuments)
      .where(sql`${wikiDocuments.embeddingStatus} = 'pending' AND ${wikiDocuments.enableAi} = 1`)
      .orderBy(sql`COALESCE(${wikiDocuments.lastEmbeddedAt}, '1970-01-01') ASC`)
      .limit(10);
      
    if (pendingDocs.length === 0) return;
    
    for (const doc of pendingDocs) {
      let textToChunk = doc.contentText || '';
      if (textToChunk.trim().length === 0 && doc.contentHtml) {
        textToChunk = stripHtml(doc.contentHtml);
      }
      
      if (textToChunk.trim().length === 0) {
        // Document is truly empty, cannot chunk. Leave as pending but update lastEmbeddedAt to push to back of queue
        await db.update(wikiDocuments)
          .set({ lastEmbeddedAt: new Date().toISOString() })
          .where(eq(wikiDocuments.id, doc.id))
          .run();
        continue;
      }
      
      const chunks = await semanticChunkText(textToChunk, env, db);
      
      if (!chunks || chunks.length === 0) {
        // AI failed or returned no chunks. Leave as pending but update lastEmbeddedAt
        await db.update(wikiDocuments)
          .set({ lastEmbeddedAt: new Date().toISOString() })
          .where(eq(wikiDocuments.id, doc.id))
          .run();
        continue;
      }
      
      const chunkRecords = chunks.map((chunk: string, index: number) => ({
        id: ulid(),
        sourceType: 'wiki',
        sourceId: doc.id,
        content: chunk,
        metadata: {
          index,
          slug: doc.slug,
          status: doc.status,
          visibility: doc.visibility,
          languageCode: doc.languageCode
        },
        tokenCount: chunk.length,
      }));
      
      // Delete old chunks for this doc
      await db.delete(wbRagData).where(sql`source_type = 'wiki' AND source_id = ${doc.id}`).run();
      
      await db.insert(wbRagData).values(chunkRecords).run();
      
      await db.update(wikiDocuments)
        .set({ embeddingStatus: 'synced', lastEmbeddedAt: new Date().toISOString() })
        .where(eq(wikiDocuments.id, doc.id))
        .run();
    }
  }
}

async function processSaveVectorize(env: Env, db: any) {
  if (!env.AI || !env.VECTOR_INDEX) return;
  
  const pendingChunks = await db.select()
    .from(wbRagData)
    .where(isNull(wbRagData.vectorId))
    .limit(5); // batches of 5 to avoid AI limit
    
  if (pendingChunks.length === 0) return;
  
  const texts = pendingChunks.map((c: any) => c.content);
  
  try {
    const aiResponse = await env.AI.run('@cf/baai/bge-base-en-v1.5', { text: texts }) as any;
    
    if (aiResponse.data) {
      const vectorsToUpsert = pendingChunks.map((chunk: any, idx: number) => ({
        id: chunk.id,
        values: aiResponse.data[idx],
        metadata: {
          sourceType: chunk.sourceType,
          sourceId: chunk.sourceId,
          ...(chunk.metadata || {})
        }
      }));
      
      await env.VECTOR_INDEX.upsert(vectorsToUpsert);
      
      // Update DB with Vector ID (using chunk ID as vector ID in vectorize)
      for (const chunk of pendingChunks) {
        await db.update(wbRagData)
          .set({ vectorId: chunk.id })
          .where(eq(wbRagData.id, chunk.id))
          .run();
      }
    }
  } catch (error) {
    console.error('[Vectorize Error]', error);
  }
}

async function processCleanupDisabledAi(env: Env, db: any) {
  // Find documents where enableAi is 0 (false)
  const disabledDocs = await db.select()
    .from(wikiDocuments)
    .where(sql`${wikiDocuments.enableAi} = 0`);
  
  for (const doc of disabledDocs) {
    // Check if there are chunks in wb_rag_data for this document
    const chunks = await db.select().from(wbRagData)
      .where(sql`source_type = 'wiki' AND source_id = ${doc.id}`);
    
    if (chunks.length > 0) {
      // Delete vectors from Vectorize
      const vectorIds = chunks.filter((c: any) => c.vectorId).map((c: any) => c.vectorId);
      if (vectorIds.length > 0 && env.VECTOR_INDEX) {
        try {
          await env.VECTOR_INDEX.deleteByIds(vectorIds);
        } catch (e) {
          console.error(`[Vectorize Delete Error] doc: ${doc.id}`, e);
        }
      }
      // Delete chunks from DB
      await db.delete(wbRagData)
        .where(sql`source_type = 'wiki' AND source_id = ${doc.id}`).run();
    }
  }
}

export async function ragSyncHandler(env: Env, ctx: ExecutionContext) {
  try {
    const db = getDb(env.DB);
    
    // Engine: Check wb_cron_jobs
    const activeJobs = await db.select().from(wbCronJobs).where(eq(wbCronJobs.status, 'active'));
    
    let shouldRunChunks = false;
    let shouldRunVectorize = false;
    let source = 'wiki';
    
    for (const job of activeJobs) {
      if (job.taskType === 'system_cleanup') {
        const payload = JSON.parse((job.payload as string) || '{}');
        if (payload.target === 'create_chunks') {
          shouldRunChunks = true;
          source = payload.source || 'wiki';
        }
        if (payload.target === 'save_vectorize') {
          shouldRunVectorize = true;
        }
      }
    }
    
    if (shouldRunChunks) {
      await processCreateChunks(env, db, source);
    }
    
    if (shouldRunVectorize) {
      await processSaveVectorize(env, db);
    }
    
    // Always run cleanup in background cron
    await processCleanupDisabledAi(env, db);
    
  } catch (err) {
    console.error('[RAG Cron Engine Error]', err);
  }
}
