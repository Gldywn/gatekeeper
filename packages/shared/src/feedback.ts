export const feedbackKinds = ["Bug report", "Feature idea", "Feedback"] as const;
export const titleLimit = 200;
export const descriptionLimit = 8000;

export interface FeedbackDraft {
  id: number;
  agent: string;
  kind: (typeof feedbackKinds)[number];
  title: string;
  description: string;
  includeVersions: boolean;
}
