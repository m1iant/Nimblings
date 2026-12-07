import { z } from "zod";

const GRAPH_LOCAL_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;

export const GraphLocalIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(GRAPH_LOCAL_ID_PATTERN, {
    message:
      "Expected a graph-local id starting with a letter and containing only letters, numbers, underscore, or hyphen",
  });

export function isGraphLocalId(value: string): boolean {
  return GRAPH_LOCAL_ID_PATTERN.test(value);
}
