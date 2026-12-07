import { Panel } from "@xyflow/react";
import { Pause, Play, RotateCcw, SkipBack, SkipForward, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type FlowRunPlayback, PLAYBACK_SPEEDS, playbackFrame, playbackStepMs } from "./graphPlayback";

/** Shared, mutable step clock: tokens read it every animation frame without re-rendering the canvas. */
export class PlaybackClock {
	private startedAt = 0;
	private elapsed = 0;
	playing = false;
	duration = 2000;

	restart(duration: number, playing: boolean) {
		this.duration = duration;
		this.elapsed = 0;
		this.startedAt = performance.now();
		this.playing = playing;
	}

	setPlaying(playing: boolean) {
		if (playing === this.playing) return;
		if (!playing) this.elapsed += performance.now() - this.startedAt;
		else this.startedAt = performance.now();
		this.playing = playing;
	}

	/** Keeps the share of the step already shown when the speed changes. */
	setDuration(duration: number) {
		const share = this.progress();
		this.elapsed = share * duration;
		this.startedAt = performance.now();
		this.duration = duration;
	}

	remaining(): number {
		return Math.max(0, this.duration * (1 - this.progress()));
	}

	progress(): number {
		const elapsed = this.elapsed + (this.playing ? performance.now() - this.startedAt : 0);
		return Math.min(1, elapsed / this.duration);
	}
}

const SPEED_KEY = "nimblings.graphPlayback.speed";

function storedSpeed(): number {
	try {
		const value = Number(localStorage.getItem(SPEED_KEY));
		return (PLAYBACK_SPEEDS as readonly number[]).includes(value) ? value : 1;
	} catch {
		return 1;
	}
}

export function useFlowRunPlayback(playback: FlowRunPlayback | undefined, onReachedLive: () => void) {
	const [index, setIndex] = useState(0);
	const [playing, setPlaying] = useState(true);
	const [speed, setSpeedState] = useState(storedSpeed);
	// Bumped by "from the start" so a restart at step 0 still restarts the step.
	const [epoch, setEpoch] = useState(0);
	const [owner, setOwner] = useState(playback);
	const clock = useMemo(() => new PlaybackClock(), []);
	const finish = useRef(onReachedLive);
	finish.current = onReachedLive;
	const last = (playback?.steps.length ?? 0) - 1;

	// Playback starts at its first step in the same render, never showing the previous playback step.
	if (owner !== playback) {
		setOwner(playback);
		setIndex(0);
		setPlaying(true);
		setEpoch(value => value + 1);
	}
	// Every step change starts the step's clock over, before tokens of the new step draw.
	useLayoutEffect(() => {
		clock.restart(playbackStepMs(speed), playing);
	}, [clock, index, playback, epoch]);
	useEffect(() => {
		clock.setPlaying(playing);
	}, [clock, playing]);
	useEffect(() => {
		clock.setDuration(playbackStepMs(speed));
	}, [clock, speed]);
	useEffect(() => {
		if (!playback || !playing) return;
		const timer = setTimeout(() => {
			if (index < last) setIndex(index + 1);
			// An unfinished Run continues live from where playback reached the present.
			else if (!playback.terminal) finish.current();
			else setPlaying(false);
		}, clock.remaining());
		return () => clearTimeout(timer);
	}, [clock, index, last, playing, playback, speed, epoch]);

	const step = useCallback((delta: number) => {
		setPlaying(false);
		setIndex(current => Math.max(0, Math.min(last, current + delta)));
	}, [last]);
	const restart = useCallback(() => {
		setIndex(0);
		setPlaying(true);
		setEpoch(value => value + 1);
	}, []);
	const toggle = useCallback(() => {
		if (!playing && index >= last && playback?.terminal) restart();
		else setPlaying(!playing);
	}, [index, last, playing, playback, restart]);
	const setSpeed = useCallback((value: number) => {
		setSpeedState(value);
		try {
			localStorage.setItem(SPEED_KEY, String(value));
		} catch {
			// The speed is a browser-local convenience.
		}
	}, []);
	const frame = useMemo(() => playback ? playbackFrame(playback, Math.min(index, last)) : undefined, [index, last, playback]);
	return { index, last, playing, speed, setSpeed, step, restart, toggle, frame, clock };
}

export function FlowRunPlaybackControls(props: {
	player: ReturnType<typeof useFlowRunPlayback>;
	terminal: boolean;
	onExit: () => void;
}) {
	const { player } = props;
	const exit = useRef(props.onExit);
	exit.current = props.onExit;
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
			const target = event.target as HTMLElement | null;
			if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
			// Arrow keys on a selected node or a resize handle move that, not the playback.
			if (event.key.startsWith("Arrow") && target?.closest(".react-flow__node, [role='separator']")) return;
			// Space on a focused button already clicks it.
			if (event.key === " " && (event.target as HTMLElement | null)?.closest("button")) return;
			if (event.key === " ") player.toggle();
			else if (event.key === "ArrowRight") player.step(1);
			else if (event.key === "ArrowLeft") player.step(-1);
			else if (event.key === "r" || event.key === "R") player.restart();
			else if (event.key === "Escape") exit.current();
			else return;
			event.preventDefault();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [player]);
	// The step's caption has its own fixed one-line row at the top of the canvas, so a long or changing
	// node name never moves the buttons; the full text stays in the row's tooltip.
	const caption = player.frame?.caption ?? "";
	return <>
	<Panel position="top-left" className="graphPlaybackTitle nodrag nopan" aria-label="Playback step">
		<p className="graphPlaybackCaption" aria-live="polite" title={caption}>{caption}</p>
	</Panel>
	<Panel position="bottom-center" className="graphPlaybackControls nodrag nopan" aria-label="FlowRun playback">
		<div className="graphPlaybackButtons">
			<button type="button" className="text-button" aria-label="Restart playback" title="Restart playback (R)" onClick={player.restart}><RotateCcw size={14} /></button>
			<button type="button" className="text-button" aria-label="Previous step" title="Previous step (←)" disabled={player.index <= 0} onClick={() => player.step(-1)}><SkipBack size={14} /></button>
			<button type="button" className="text-button" aria-label={player.playing ? "Pause playback" : "Resume playback"} title="Play/pause (Space)" onClick={player.toggle}>
				{player.playing ? <Pause size={14} /> : <Play size={14} />}
			</button>
			<button type="button" className="text-button" aria-label="Next step" title="Next step (→)" disabled={player.index >= player.last} onClick={() => player.step(1)}><SkipForward size={14} /></button>
			<label className="graphPlaybackSpeed">Speed
				<select aria-label="Playback speed" value={player.speed} onChange={event => player.setSpeed(Number(event.target.value))}>
					{PLAYBACK_SPEEDS.map(speed => <option key={speed} value={speed}>{speed}×</option>)}
				</select>
			</label>
			<span className="graphPlaybackCount muted">{Math.min(player.index + 1, player.last + 1)} / {player.last + 1}</span>
			<button type="button" className="text-button" aria-label="Exit playback" title={props.terminal ? "Exit playback (Esc)" : "Exit playback and follow the FlowRun (Esc)"} onClick={props.onExit}><X size={14} /> Exit</button>
		</div>
	</Panel>
	</>;
}
