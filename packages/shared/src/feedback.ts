export const feedbackKinds = ["Bug report", "Feature idea", "Feedback"] as const;
export const titleLimit = 200;
export const descriptionLimit = 8000;

export interface FeedbackFields {
  kind: (typeof feedbackKinds)[number];
  title: string;
  description: string;
  includeVersions: boolean;
}

export interface FeedbackDraft extends FeedbackFields {
  id: number;
  agent: string;
  harness: string | null;
}
