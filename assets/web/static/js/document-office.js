// Reads the text of a Word, Excel or PowerPoint file in a worker. documents.js loads this when somebody
// chooses one.
import { openInWorker } from "./document-worker.js";

export async function open(data, { signal, extension }) {
  const { opened, read, close } = await openInWorker("document-office-worker", { open: data, extension }, { signal });
  return { ...opened, read, close };
}
