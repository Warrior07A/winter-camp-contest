export type DocumentStatus = "queued" | "extracting" | "extracted" | "failed";
export type ReviewStatus = "pending" | "approved" | "corrected";

export type Progress = {
  pending: number;
  approved: number;
  corrected: number;
  carriedOver: number;
  gaps: number;
  gapsPending: number;
  total: number;
  reviewed: number;
};

export type DocumentSummary = {
  id: string;
  type: string;
  typeLabel: string;
  title: string;
  status: DocumentStatus;
  lastError: string | null;
  currentVersion: {
    id: string;
    number: number;
    status: DocumentStatus;
    error: string | null;
    createdAt: string;
  } | null;
  progress: Progress;
  createdAt: string;
  updatedAt: string;
};

export type Review = {
  action: "approved" | "corrected";
  originalValue: string | null;
  correctedValue: string | null;
  note: string | null;
  reviewer: string;
  createdAt: string;
  carriedOver: boolean;
};

export type FieldValue = {
  id: string;
  fieldKey: string;
  fieldLabel: string;
  extractedValue: string | null;
  effectiveValue: string | null;
  isGap: boolean;
  gapCode: string | null;
  gapReason: string | null;
  evidence: { quote: string; start: number; end: number } | null;
  reviewStatus: ReviewStatus;
  carriedOver: boolean;
  carriedFromValueId: string | null;
  evidenceChanged: boolean;
  review: Review | null;
  previous: {
    id: string;
    versionNumber: number;
    extractedValue: string | null;
    effectiveValue: string | null;
    reviewStatus: ReviewStatus;
    isGap: boolean;
    gapReason: string | null;
    evidenceQuote: string | null;
    review: Review | null;
  } | null;
};

export type VersionSummary = {
  id: string;
  number: number;
  status: DocumentStatus;
  error: string | null;
  filename: string;
  createdAt: string;
  extractionStartedAt: string | null;
  extractionFinishedAt: string | null;
  progress: Progress;
};

export type DocumentDetail = {
  document: {
    id: string;
    type: string;
    typeLabel: string;
    title: string;
    status: DocumentStatus;
    lastError: string | null;
    currentVersionId: string;
    createdAt: string;
    updatedAt: string;
  };
  versions: VersionSummary[];
  activeVersion: {
    id: string;
    number: number;
    status: DocumentStatus;
    error: string | null;
    filename: string;
    createdAt: string;
    extractionStartedAt: string | null;
    extractionFinishedAt: string | null;
    llmModel: string | null;
    isCurrent: boolean;
  };
  expectedFields: Array<{ key: string; label: string; description: string }>;
  values: FieldValue[];
  progress: Progress;
  sourceText: string | null;
};

export type DocumentType = {
  type: string;
  label: string;
  fields: Array<{ key: string; label: string; description: string }>;
};

export type ReviewInput = {
  action: "approve" | "correct";
  value?: string;
  note?: string;
  reviewer?: string;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, init);
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(text || `Request failed (${response.status})`);
  }
  if (!response.ok) {
    const message = (body as { error?: string } | null)?.error ?? `Request failed (${response.status})`;
    throw new Error(message);
  }
  return body as T;
}

export async function getDocuments(): Promise<DocumentSummary[]> {
  const data = await request<{ documents: DocumentSummary[] }>("/documents");
  return data.documents;
}

export async function getDocument(id: string, versionId?: string | null): Promise<DocumentDetail> {
  const query = versionId ? `?version=${encodeURIComponent(versionId)}` : "";
  return request<DocumentDetail>(`/documents/${id}${query}`);
}

export async function getDocumentTypes(): Promise<DocumentType[]> {
  const data = await request<{ types: DocumentType[] }>("/document-types");
  return data.types;
}

export async function createDocument(form: FormData): Promise<{ documentId: string }> {
  return request<{ documentId: string }>("/documents", { method: "POST", body: form });
}

export async function uploadVersion(documentId: string, form: FormData): Promise<{ versionId: string }> {
  return request<{ versionId: string }>(`/documents/${documentId}/versions`, {
    method: "POST",
    body: form,
  });
}

export async function reviewField(valueId: string, input: ReviewInput): Promise<unknown> {
  return request(`/values/${valueId}/review`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

export async function resetReview(valueId: string): Promise<unknown> {
  return request(`/values/${valueId}/review`, { method: "DELETE" });
}

export async function retryDocument(documentId: string): Promise<unknown> {
  return request(`/documents/${documentId}/retry`, { method: "POST" });
}
