/** The blocking recall Worker, loading for 100 ms first: a message sent to it in that time reaches nobody (47934). */
await new Promise((resolve) => setTimeout(resolve, 100))
await import("./recall-blocks.worker.ts")

export {}
