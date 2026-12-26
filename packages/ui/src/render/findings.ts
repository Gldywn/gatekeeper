import type { SensitivityRecord } from "@gatekeeper/shared";
import { escapeName } from "../html";

const symbol = (paths: string) =>
  `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;

// Recorded decisions keep the meaning of the question asked at the time.
export const previousAlerts = {
  personal_disclosure: {
    label: "Personal data",
    icon: symbol(
      '<path d="M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0M4.5 21v-2a4 4 0 0 1 4-4h7a4 4 0 0 1 4 4v2"/>',
    ),
    tone: "m2",
    sentence: "May identify people.",
  },
  organization_disclosure: {
    label: "Company data",
    icon: symbol(
      '<path d="M4 13v7.5h16V13M4.6 3.5h14.8l2.4 6a3.3 3.3 0 0 1-6.55.35 3.3 3.3 0 0 1-6.5 0 3.3 3.3 0 0 1-6.55-.35zM9 20.5V16h6v4.5"/>',
    ),
    tone: "m3",
    sentence: "May expose company data.",
  },
  action_danger: {
    label: "Risky actions",
    icon: symbol(
      '<path d="M10 4a2.3 2.3 0 0 1 4 0l8 14a2 2 0 0 1-2 3H4a2 2 0 0 1-2-3ZM12 10v3m0 4h.01"/>',
    ),
    tone: "m1",
    sentence: "May trigger risky actions.",
  },
  secret_disclosure: {
    label: "Secrets",
    icon: symbol(
      '<path d="M2 7q5-2 10 1 5-3 10-1v4c0 6-4 9-10 4-6 5-10 2-10-4Z"/><path d="m6 11 2.5.7M18 11l-2.5.7" stroke-width="2.3"/>',
    ),
    tone: "m1",
    sentence: "May expose secrets or credentials.",
  },
  insufficient_context: {
    label: "Unclear context",
    icon: symbol(
      '<path d="M4.5 3.5h15a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H11l-6 4v-4h-.5a2 2 0 0 1-2-2v-10a2 2 0 0 1 2-2Z"/><path d="M9.7 8.4c.5-2.8 4.7-2.4 4.7.1 0 1.8-2.4 1.9-2.4 3M12 14.3v.1"/>',
    ),
    tone: "m1",
    sentence: "There’s too little context to assess the risks.",
  },
};

export const alerts = {
  identity: {
    label: "Identity",
    icon: symbol(
      '<rect x="4.5" y="5" width="15" height="16.5" rx="2.5"/><path d="M12 2v5M9 18c0-3.1 6-3.1 6 0"/><circle cx="12" cy="11.5" r="1.7"/>',
    ),
    tone: "m2",
    sentence: "May identify people.",
  },
  money: {
    label: "Finances and ID",
    icon: symbol(
      '<path d="M20 10.5V8a1 1 0 0 0-1-1H5a2 2 0 0 1-.3-4L17 2.7V7M3 5v13a2 2 0 0 0 2 2h14a1 1 0 0 0 1-1v-3"/><path d="M21.5 10.8h-5a2.6 2.6 0 0 0 0 5.2h5Z"/>',
    ),
    tone: "m2",
    sentence: "May expose financial data or ID documents.",
  },
  company: previousAlerts.organization_disclosure,
  secret: previousAlerts.secret_disclosure,
  unknown: {
    ...previousAlerts.insufficient_context,
    label: "Unknown content",
    sentence: "Can’t tell what some fields contain.",
  },
};
export const allAlerts = { ...alerts, ...previousAlerts };
export const dataMarks = {
  personal_data: previousAlerts.personal_disclosure,
  client_data: alerts.company,
};
const literal = {
  label: "Sensitive value",
  icon: symbol('<path d="M8 6H5v12h3M16 6h3v12h-3M10 10v3m4-3v3"/>'),
  tone: "m2",
};
type Category = typeof literal;

export function reviewIcon({ icon, label, tone }: Category, source = "") {
  const name = source ? `${escapeName(source)}: ${label}` : label;
  const tip = source ? `${escapeName(source)}&#10;${label}` : label;
  return `<span class="review-icon ${tone}" role="img" aria-label="${name}" data-tip="${tip}">${icon}</span>`;
}

// Preserve unknown ids in exports without giving them a name or an icon in the window.
export function recordedFlags(record?: SensitivityRecord) {
  const flags: { category?: Category; label: string; source: string }[] = [];
  if (!record) return flags;
  function add(category: Category, source = "") {
    flags.push({ category, source, label: category.label });
  }
  if ("marks" in record) {
    for (const mark of record.marks) add(dataMarks[mark], "Permissions");
    const { check } = record;
    if (check?.concerns)
      for (const id of check.concerns) {
        if (Object.hasOwn(allAlerts, id)) add(allAlerts[id as keyof typeof allAlerts], check.name);
        else flags.push({ source: check.name, label: id });
      }
  } else {
    if (record.pii) add(dataMarks.personal_data);
    if (record.value) add(literal);
    if (record.client) add(dataMarks.client_data);
  }
  return flags;
}

export function historyIcons(record?: SensitivityRecord) {
  const sources = new Map<Category, string[]>();
  for (const { category, source } of recordedFlags(record)) {
    if (category) sources.set(category, [...(sources.get(category) ?? []), source]);
  }
  if (!sources.size) return "";
  const order =
    record && "marks" in record
      ? record.check?.concerns?.some((id) => Object.hasOwn(previousAlerts, id))
        ? Object.values(previousAlerts)
        : [dataMarks.personal_data, ...Object.values(alerts)]
      : Array.from(sources.keys());
  return `<span class="act-flags">${order
    .map((category) => {
      const names = sources.get(category);
      return names ? reviewIcon(category, names.join(" + ")) : "";
    })
    .join("")}</span>`;
}
