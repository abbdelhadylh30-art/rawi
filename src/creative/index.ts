/**
 * The creative intelligence layer. `scriptwriter` orchestrates the others:
 *
 *   brief        collects the verbatim facts a script may use
 *   rules        the built-in writer (three modes, native EN + AR)
 *   llm          OpenAI-compatible model access with retries
 *   ground       rejects numbers and claims the page does not make
 *   evaluate     measured technical quality plus creative judgement
 */
export { buildBrief, evidenceText, type PageEvidence } from './brief.ts';
export { writeScript, writeScriptFromBrief, regenerateHooks, applyHook, refreshDuration, type ScriptInput, type ScriptDeps } from './scriptwriter.ts';
export { writeRulesScript, selectScenes, estimateDuration, fitToDuration, lineSeconds, openingLine } from './rules.ts';
export { groundLine, failingLines } from './ground.ts';
export { llmConfig, llmConfigured } from './llm.ts';
export { evaluateTechnical, judgeScript, applyJudgement, summarise, DIMENSIONS, type JudgeScores } from './evaluate.ts';
