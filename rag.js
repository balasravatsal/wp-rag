import { Pinecone } from '@pinecone-database/pinecone';
import { GoogleGenerativeAI } from '@google/generative-ai';
import dotenv from 'dotenv';
import crypto from 'crypto';

dotenv.config();

const pinecone = new Pinecone({ apiKey: process.env.PINECONE_API_KEY });
const geminiAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const embeddingModel = geminiAI.getGenerativeModel({ model: 'text-embedding-004' });
const generativeModel = geminiAI.getGenerativeModel({ model: 'gemini-2.5-flash' });

const INDEX_PREFIX = process.env.PINECONE_INDEX_PREFIX ?? 'whatsapp-rag';
const INDEX_CACHE = new Map();

function createIndexNameForUser(userId) {
  const hash = crypto.createHash('sha1').update(userId ?? 'unknown').digest('hex').slice(0, 10);
  return `${INDEX_PREFIX}-${hash}`;
}

async function getOrCreateIndex(indexName, dimension) {
  if (INDEX_CACHE.has(indexName)) {
    return INDEX_CACHE.get(indexName);
  }

  const indexesResult = await pinecone.listIndexes();
  const indexList = Array.isArray(indexesResult)
    ? indexesResult
    : indexesResult.indexes || indexesResult.data || [];

  const exists = indexList.some((i) => i.name === indexName || i === indexName);

  if (!exists) {
    await pinecone.createIndex({
      name: indexName,
      dimension,
      metric: 'cosine',
      spec: { serverless: { cloud: 'aws', region: 'us-east-1' } },
    });
    await pinecone.waitForIndexReady(indexName, 60000);
  }

  const readyIndex = pinecone.index(indexName);
  INDEX_CACHE.set(indexName, readyIndex);
  return readyIndex;
}

async function getEmbedding(text) {
  const result = await embeddingModel.embedContent(text);
  return result.embedding.values;
}

export async function saveMessageToVectorDB({ id, text, sender }) {
  const sanitized = text?.trim();
  if (!sanitized) return;

  const embedding = await getEmbedding(sanitized);
  const indexName = createIndexNameForUser(sender);
  const index = await getOrCreateIndex(indexName, embedding.length);

  await index.upsert([
    {
      id: id ?? Date.now().toString(),
      values: embedding,
      metadata: {
        text: sanitized,
        sender,
        timestamp: new Date().toISOString(),
      },
    },
  ]);
}

export async function answerQuestion({ sender, question }) {
  const sanitizedQuestion = question?.trim();
  if (!sanitizedQuestion) return 'I need a question to answer.';

  const questionEmbedding = await getEmbedding(sanitizedQuestion);
  const indexName = createIndexNameForUser(sender);
  const index = await getOrCreateIndex(indexName, questionEmbedding.length);

  const queryResponse = await index.query({
    vector: questionEmbedding,
    topK: 3,
    includeMetadata: true,
  });

  if (!queryResponse.matches || queryResponse.matches.length === 0) {
    return 'I could not find any relevant info yet. Try adding more notes first.';
  }

  const context = queryResponse.matches
    .map((match) => match.metadata?.text ?? '')
    .filter(Boolean)
    .join('\n---\n');

  const prompt = `
You are a helpful assistant for WhatsApp users. Answer using ONLY the context. If you do not find the answer in the context, say that you could not find it.

--- CONTEXT ---
${context}
--- END OF CONTEXT ---

QUESTION: ${sanitizedQuestion}
ANSWER:
`;

  const result = await generativeModel.generateContent(prompt);
  const response = await result.response;
  return response.text().trim();
}