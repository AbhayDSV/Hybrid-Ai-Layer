import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { Badge, EmptyRow, ErrorBanner, PageHeader, Spinner, formatBytes, formatDate } from "../components/ui";

const STATUS = {
  processing: { label: "Processing", tone: "indigo" },
  processed: { label: "Ready", tone: "emerald" },
  failed: { label: "Failed", tone: "red" }
};

export default function Documents() {
  const [documents, setDocuments] = useState(null);
  const [error, setError] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [deleting, setDeleting] = useState(null);
  const fileRef = useRef(null);

  const load = useCallback(async () => {
    try {
      const result = await api.documents();
      setDocuments(result.documents);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Refresh while any document is still moving through processing.
  useEffect(() => {
    if (!documents?.some(doc => doc.status === "processing")) return;
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [documents, load]);

  async function upload(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    setUploading(true);
    setError(null);

    try {
      await api.uploadDocument(file);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setUploading(false);
    }
  }

  async function remove(doc) {
    if (!window.confirm(`Delete "${doc.originalName}"? The assistant will stop using it.`)) return;

    setDeleting(doc.documentId);
    setError(null);

    try {
      await api.deleteDocument(doc.documentId);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setDeleting(null);
    }
  }

  return (
    <div className="mx-auto max-w-6xl px-4 py-6">
      <PageHeader
        title="Documents"
        description="PDF and DOCX files (up to 10 MB) become the knowledge base the chatbot answers from."
        actions={
          <>
            <input
              ref={fileRef}
              type="file"
              accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              className="hidden"
              onChange={upload}
            />
            <button className="btn-primary" onClick={() => fileRef.current?.click()} disabled={uploading}>
              {uploading && <Spinner />} Upload document
            </button>
          </>
        }
      />

      <ErrorBanner error={error} onClose={() => setError(null)} />

      <div className="card overflow-x-auto">
        <table className="min-w-full divide-y divide-slate-200">
          <thead className="bg-slate-50">
            <tr>
              <th className="th">Name</th>
              <th className="th">Status</th>
              <th className="th">Size</th>
              <th className="th">Chunks</th>
              <th className="th">Uploaded</th>
              <th className="th"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {documents === null && <EmptyRow colSpan={6}><Spinner /> Loading…</EmptyRow>}
            {documents?.length === 0 && <EmptyRow colSpan={6}>No documents yet. Upload a PDF or DOCX to get started.</EmptyRow>}
            {documents?.map(doc => {
              const status = STATUS[doc.status] || { label: doc.status, tone: "slate" };

              return (
                <tr key={doc.documentId}>
                  <td className="td max-w-xs truncate font-medium text-slate-900" title={doc.originalName}>{doc.originalName}</td>
                  <td className="td">
                    <Badge tone={status.tone}>{status.label}</Badge>
                    {doc.status === "failed" && doc.error && (
                      <div className="mt-1 max-w-xs text-xs text-red-600">{doc.error}</div>
                    )}
                  </td>
                  <td className="td tabular-nums">{formatBytes(doc.sizeBytes)}</td>
                  <td className="td tabular-nums">{doc.chunkCount ?? "—"}</td>
                  <td className="td whitespace-nowrap">{formatDate(doc.createdAt)}</td>
                  <td className="td text-right">
                    <button
                      className="btn-danger"
                      onClick={() => remove(doc)}
                      disabled={deleting === doc.documentId || doc.status === "processing"}
                    >
                      {deleting === doc.documentId && <Spinner />} Delete
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <p className="mt-3 text-xs text-slate-500">
        Uploaded files are processed in the background (extract → chunk → embed → index). A document
        is used for answers once its status is Ready.
      </p>
    </div>
  );
}
