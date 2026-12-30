export interface Job {
  id: string;
  url: string;
  urlHash: string;
}

export interface JobStatus {
  url: string;
  status: "queued" | "processing" | "completed" | "failed" | "cancelled";
  attempts: number;
}
