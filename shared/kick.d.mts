export function kickChannel(url: string): string | null;
export function kickRecording(url: string): { url: string; startedAt: number | null } | null;
export function kickRecordingName(startedAt: number | null): string;
