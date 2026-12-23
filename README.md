# RAG Chatbot

A retrieval-augmented generation (RAG) chatbot. Upload PDF or DOCX documents and ask questions; answers come from your documents with page-level sources.

Answers are **hybrid**: a local model (Ollama) answers first, and Amazon Bedrock is used only when the local answer is not good enough and cloud fallback is enabled.

## Architecture

```
                 ┌──────────────── Ingestion ────────────────┐
 Upload ──▶ validate ──▶ extract text ──▶ chunk ──▶ embed ──▶ MongoDB Atlas
 (PDF/DOCX)  (type check)  (pdfjs/mammoth)  (1000/150)  (Ollama)   (document_chunks)

                 ┌───────────────── Chat ─────────────────────┐
 Question ──▶ embed ──▶ vector search ──▶ build context ──▶ local LLM ──▶ grounding check ──▶ answer + sources
                        (Atlas $vectorSearch)  (S1, S2…)    (Ollama)        │ fails
                                                                            ▼
                                                            Bedrock (optional) ──▶ grounding check
```

**Chat modes**

| Mode | Behaviour |
|---|---|
| `auto` (default) | Search the documents first; if they don't support an answer, answer from general knowledge |
| `rag` | Documents only. If nothing relevant is found, it says so instead of guessing |
| `general` | Skip the documents |

**Grounding checks**: a document answer is accepted only if it cites retrieved sources (S1, S2…), shares wording with the cited text, and every number in the answer appears in the cited text. This catches invented figures such as leave days or amounts.

## Project structure

```
backend/
  src/
    server.js                     Start-up and graceful shutdown
    app.js                        Express app: middleware and routes
    config/
      env.js                      Environment variables, validated once
      database.js                 MongoDB connection and indexes
    middleware/
      api-key.js                  X-API-Key authentication
      error-handler.js            404 and error responses
    routes/
      chat.routes.js              POST /api/chat
      document.routes.js          /api/documents (list, upload, get, delete)
    repositories/
      document.repository.js      documents collection
      chunk.repository.js         document_chunks collection and vector search
    services/
      ingestion/
        ingestion.service.js      Upload → extract → chunk → embed → store
        extractor.js              PDF and DOCX text extraction
        chunker.js                Overlapping text chunks
      rag/
        retriever.js              Embed question and find relevant chunks
        context-builder.js        Numbered evidence and citations
      llm/
        prompts.js                System prompts and JSON answer parsing
        ollama.provider.js        Local chat model
        bedrock.provider.js       Cloud fallback model
        embedding.provider.js     Local embedding model
      chat/
        chat.service.js           Routing and hybrid local → cloud answering
        grounding.js              Checks an answer against its sources
      storage/
        s3.storage.js             Optional S3 copy of uploaded originals
  scripts/
    setup-vector-index.js         Creates the Atlas Vector Search index

frontend/                         React + Vite + Tailwind
  src/
    api.js                        Backend API client
    App.jsx                       Routes
    components/                   Layout and shared UI
    pages/
      Chat.jsx                    Chat with sources, mode and document filter
      Documents.jsx               Upload, status and delete
```

## Prerequisites

- Node.js 20+
- [Ollama](https://ollama.com) with a chat model and an embedding model:
  ```bash
  ollama pull llama3.2:3b
  ollama pull nomic-embed-text
  ```
- A MongoDB Atlas cluster (Vector Search requires Atlas)
- Optional: AWS credentials with Bedrock access (cloud fallback) and an S3 bucket (keeps uploaded originals)

## Setup

```bash
# 1. Backend
cd backend
npm install
cp .env.example .env              # fill in MONGODB_URI, API_KEY, OLLAMA_URL...
npm run setup:index               # create the vector search index (once)
npm run dev                       # http://127.0.0.1:3001

# 2. Frontend (new terminal)
cd frontend
npm install
cp .env.example .env.local        # set VITE_API_KEY to the backend API_KEY
npm run dev                       # http://localhost:3000
```

Open http://localhost:3000, upload a document on **Documents**, wait until it shows **Ready**, then ask questions in **Chat**.

## API

All `/api` routes require the `X-API-Key` header.

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Health check (no key needed) |
| `POST` | `/api/chat` | Ask a question |
| `GET` | `/api/documents` | List documents |
| `POST` | `/api/documents` | Upload a PDF/DOCX (multipart field `file`, max 10 MB) |
| `GET` | `/api/documents/:id` | Document status |
| `DELETE` | `/api/documents/:id` | Delete a document and its chunks |

**Ask a question**

```bash
curl -X POST http://127.0.0.1:3001/api/chat \
  -H "X-API-Key: $API_KEY" -H "Content-Type: application/json" \
  -d '{"query": "How many days of annual leave do employees get?", "mode": "auto"}'
```

```json
{
  "success": true,
  "route": "rag",
  "answer": "Employees receive 20 days of annual leave per year.",
  "provider": "ollama",
  "model": "llama3.2:3b",
  "citations": [
    { "source_id": "S1", "document_name": "handbook.pdf", "page_number": 4, "score": 0.83 }
  ],
  "escalated": false,
  "processing_time_ms": 2140
}
```

Optional body fields: `mode` (`auto` | `rag` | `general`) and `document_id` (limits the search to one document).

**Upload a document**

```bash
curl -X POST http://127.0.0.1:3001/api/documents \
  -H "X-API-Key: $API_KEY" -F "file=@handbook.pdf"
```

Processing runs in the background. Poll `GET /api/documents/:id` until `status` is `processed` (or `failed`, with a reason in `error`).

## Configuration

See [backend/.env.example](backend/.env.example) for every setting. The main ones:

| Variable | Default | Purpose |
|---|---|---|
| `LOCAL_MODEL` | — | Ollama chat model |
| `EMBEDDING_MODEL` | `nomic-embed-text` | Ollama embedding model |
| `RAG_CHUNK_SIZE` / `RAG_CHUNK_OVERLAP` | `1000` / `150` | Chunk size and overlap, in characters |
| `RAG_TOP_K` | `5` | Chunks retrieved per question |
| `RAG_MIN_SCORE` | `0.65` | Minimum similarity for a chunk to count as evidence |
| `CLOUD_FALLBACK_ENABLED` | `false` | Allow Bedrock for general questions |
| `RAG_CLOUD_FALLBACK_ENABLED` | `false` | Also allow sending document excerpts to Bedrock |

## Notes

- The frontend's `VITE_API_KEY` is embedded in the browser bundle. That is fine for local or internal use. Put real user login in front of it before exposing the app publicly.
- Documents are processed inside the API process. If the server restarts mid-processing, the document is marked **Failed** and can be uploaded again.
- Changing `EMBEDDING_MODEL` makes existing documents unsearchable until they are uploaded again (vectors from different models are not comparable).
