-- Theory questions: a written answer that the course's teacher marks by hand, with a score and a comment.
-- An attempt that includes one waits for marking ('pending') and only then gets its score and pass/fail.
ALTER TABLE quiz_attempts ALTER COLUMN score DROP NOT NULL;                        -- no score until marked
ALTER TABLE quiz_attempts ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'graded'
  CHECK (status IN ('graded', 'pending'));
ALTER TABLE quiz_attempts ADD COLUMN IF NOT EXISTS auto_correct integer;           -- auto-marked questions answered correctly
ALTER TABLE quiz_attempts ADD COLUMN IF NOT EXISTS marks jsonb;                    -- { questionId: { score, max, comment } }
ALTER TABLE quiz_attempts ADD COLUMN IF NOT EXISTS marked_by uuid REFERENCES users(id);
ALTER TABLE quiz_attempts ADD COLUMN IF NOT EXISTS marked_at timestamptz;
CREATE INDEX IF NOT EXISTS quiz_attempts_pending_idx ON quiz_attempts (created_at) WHERE status = 'pending';

-- The learner's attempt that is waiting for marking (they can't try again until it is marked).
ALTER TABLE quiz_states ADD COLUMN IF NOT EXISTS pending_attempt_id uuid REFERENCES quiz_attempts(id);
