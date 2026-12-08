-- Google AI Pro / Ultra (and Code Assist Standard / Enterprise) speak the
-- Code Assist backend: a Gemini body wrapped with a project id, sent to
-- cloudcode-pa.googleapis.com/v1internal. It needs its own style rather
-- than reusing `gemini`, whose conversion path names the model and the key
-- in a plain generativelanguage URL.
--
-- Kept in its own migration: PostgreSQL cannot use an enum value added in
-- the same transaction that adds it.
ALTER TYPE "ApiStyle" ADD VALUE 'gemini_code_assist';
