import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { NimblingsLogo } from "./nimblingsLogo";
import "./authGate.css";

export const AUTH_REQUIRED_EVENT = "nimblings:auth-required";

type AuthState =
	| { kind: "checking" }
	| { kind: "open"; required: boolean }
	| { kind: "locked" };

export function notifyAuthRequired(): void {
	if (typeof window !== "undefined") {
		window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT));
	}
}

export function AuthGate({ children }: { children: ReactNode }) {
	const [state, setState] = useState<AuthState>({ kind: "checking" });
	const [password, setPassword] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const passwordInputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (state.kind === "locked") {
			passwordInputRef.current?.focus();
		}
	}, [state.kind]);

	const checkStatus = useCallback(async () => {
		try {
			const response = await fetch("/auth/status", {
				method: "GET",
				credentials: "same-origin",
				headers: { accept: "application/json" },
			});
			if (!response.ok) {
				setState({ kind: "open", required: false });
				return;
			}
			const data = (await response.json()) as { required?: boolean; authenticated?: boolean };
			if (data.required && !data.authenticated) {
				setState({ kind: "locked" });
			} else {
				setState({ kind: "open", required: Boolean(data.required) });
			}
		} catch {
			setState({ kind: "open", required: false });
		}
	}, []);

	useEffect(() => {
		void checkStatus();
	}, [checkStatus]);

	const [signingOut, setSigningOut] = useState(false);
	const [signOutError, setSignOutError] = useState<string | null>(null);

	useEffect(() => {
		const onAuthRequired = () => {
			setError(null);
			setSignOutError(null);
			setState({ kind: "locked" });
		};
		window.addEventListener(AUTH_REQUIRED_EVENT, onAuthRequired);
		return () => window.removeEventListener(AUTH_REQUIRED_EVENT, onAuthRequired);
	}, []);

	async function handleSubmit(event: FormEvent) {
		event.preventDefault();
		if (submitting || !password) return;
		setSubmitting(true);
		setError(null);
		try {
			const response = await fetch("/auth/login", {
				method: "POST",
				credentials: "same-origin",
				headers: { "content-type": "application/json", accept: "application/json" },
				body: JSON.stringify({ password }),
			});
			if (response.ok) {
				setPassword("");
				setSignOutError(null);
				setState({ kind: "open", required: true });
				return;
			}
			let message = "Invalid access password.";
			try {
				const data = (await response.json()) as { message?: string };
				if (data.message) message = data.message;
			} catch {
				// Keep fallback message.
			}
			setError(message);
		} catch {
			setError("Could not reach the Nimblings server.");
		} finally {
			setSubmitting(false);
		}
	}

	async function handleSignOut() {
		if (signingOut) return;
		setSigningOut(true);
		setSignOutError(null);
		try {
			const response = await fetch("/auth/logout", {
				method: "POST",
				credentials: "same-origin",
				headers: { accept: "application/json" },
			});
			if (response.ok || response.status === 401) {
				setPassword("");
				setError(null);
				setSignOutError(null);
				setState({ kind: "locked" });
				return;
			}
			setSignOutError(`Sign-out failed (HTTP ${response.status}). Your session may still be active.`);
		} catch {
			setSignOutError("Could not reach the server to confirm sign-out. Your session may still be active.");
		} finally {
			setSigningOut(false);
		}
	}

	if (state.kind === "checking") {
		return <div className="empty-panel" role="status">Loading…</div>;
	}

	if (state.kind === "locked") {
		return (
			<main className="auth-gate">
				<form className="auth-gate-card" onSubmit={handleSubmit}>
					<div className="auth-gate-brand">
						<NimblingsLogo size={44} />
						<div>
							<h1 className="auth-gate-title">Nimblings</h1>
							<p className="auth-gate-subtitle">Enter the access password to continue.</p>
						</div>
					</div>
					<label className="auth-gate-label" htmlFor="nimblings-auth-password">
						Access password
					</label>
					<input
						ref={passwordInputRef}
						id="nimblings-auth-password"
						className="auth-gate-input"
						type="password"
						autoComplete="current-password"
						value={password}
						onChange={(event) => setPassword(event.target.value)}
						placeholder="Enter password"
						disabled={submitting}
					/>
					{error ? (
						<p className="auth-gate-error" role="alert">{error}</p>
					) : null}
					<button
						type="submit"
						className="auth-gate-submit"
						disabled={submitting || !password}
					>
						{submitting ? "Unlocking…" : "Unlock"}
					</button>
				</form>
			</main>
		);
	}

	return (
		<>
			{children}
			{state.required ? (
				<div className="auth-gate-controls">
					{signOutError ? (
						<div className="auth-gate-signout-alert" role="alert">
							<span>{signOutError}</span>
							<button type="button" onClick={() => void handleSignOut()} disabled={signingOut}>
								{signingOut ? "Signing out…" : "Retry sign-out"}
							</button>
							<button type="button" onClick={() => setSignOutError(null)} aria-label="Dismiss sign-out error">
								Dismiss
							</button>
						</div>
					) : null}
					<button
						type="button"
						className="auth-gate-signout"
						onClick={() => void handleSignOut()}
						disabled={signingOut}
						title="Sign out of remote Nimblings session"
					>
						{signingOut ? "Signing out…" : "Sign out"}
					</button>
				</div>
			) : null}
		</>
	);
}
