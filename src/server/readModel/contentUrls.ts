export function nodeResultContentUrl(sessionId: string, flowRunId: string, nodeResultId: string): string {
	return `/sessions/${encodeURIComponent(sessionId)}/flow-runs/${encodeURIComponent(flowRunId)}/node-results/${encodeURIComponent(nodeResultId)}/content`;
}

export function outputContentUrl(sessionId: string, flowRunId: string, outputEmissionId: string): string {
	return `/sessions/${encodeURIComponent(sessionId)}/flow-runs/${encodeURIComponent(flowRunId)}/outputs/${encodeURIComponent(outputEmissionId)}/content`;
}

export function variableContentUrl(sessionId: string, flowRunId: string, variableName: string): string {
	return `/sessions/${encodeURIComponent(sessionId)}/flow-runs/${encodeURIComponent(flowRunId)}/variables/${encodeURIComponent(variableName)}/content`;
}

export function artifactContentPath(sessionId: string, artifactId: string): string {
	return `/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/content`;
}
