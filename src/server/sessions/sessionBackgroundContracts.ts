import type { BackgroundNoticeFact, BackgroundNoticeReason, BackgroundOwnerFact, BackgroundOriginFact, BackgroundFlowRunFact } from "../../storage";

/** Public read DTOs: ownership is machine identity, never inferred from labels. */
export type BackgroundOwnerRef = BackgroundOwnerFact;
export type BackgroundOriginDTO = BackgroundOriginFact;
export type BackgroundNoticeDTO = BackgroundNoticeFact;
export type BackgroundNoticeReasonDTO = BackgroundNoticeReason;
export type BackgroundFlowRunDTO = BackgroundFlowRunFact;
export type BackgroundReminderDTO = {
	can_cancel?: boolean; cancel_blocked_reason?: string;
	cancelled_by?: { kind: "captain" | "kill" | "user" } | { kind: "teammate"; teammate_id: string; name?: string };
	reminder_id: string; notice_id: string; note: string; created_at: string; due_at: string; delay_seconds: number;
	state: "pending" | "fired" | "delivered" | "cancelled"; fired_at?: string; cancelled_at?: string;
	delivered_item_id?: string; delivered_at?: string; delivery_exhausted?: true;
	owner: BackgroundOwnerRef; origin: BackgroundOriginDTO;
};
export type SessionBackgroundWorkDTO = { reminders: BackgroundReminderDTO[]; flows: BackgroundFlowRunDTO[]; notices: BackgroundNoticeDTO[] };
