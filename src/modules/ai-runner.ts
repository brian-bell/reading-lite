/** The part of the Workers AI binding this service calls. */
export interface AiRunner {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}
