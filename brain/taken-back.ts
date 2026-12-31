/**
 * What the agent told somebody as so, as done or as enough, and had to take back. Within one day Morsel set a timer for a page
 * it had seen it could not reach, handed on a tool without the instructions its makers give for it, and sent its owner to
 * switches that were not there (31 Dec 2026). Each time the owner found it by asking once more, each left a lesson of that one
 * case or none, and nothing counted that they were one thing. Found by the request that forms the memory of a stretch
 * (brain/sleep.ts), which has the whole of it before it; counted by the measure `takenback` (brain/measures.ts).
 */
export const TAKEN_BACK_KIND = 'memory.takenback.v1';
/** `by`: whether somebody had to ask before it came out, or the agent said so itself. `event` is its own message that said it. */
export interface TakenBack { by: 'asked' | 'self'; what: string; check: string; event: string }
export interface TakenBackData { episode: string; back: TakenBack[] }
