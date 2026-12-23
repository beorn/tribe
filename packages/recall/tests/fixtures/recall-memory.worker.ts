/**
 * The real recall Worker over an empty in-memory recall index. A Worker does not see a RECALL_DB_PATH the test file
 * set on its own thread (measured: it opened the live index), so the index is chosen here, inside the Worker. The
 * first request is handled only after this file has run, and db.ts reads the path when it opens the index.
 */
import "../../src/lib/recall-worker.ts"

process.env.RECALL_DB_PATH = ":memory:"
