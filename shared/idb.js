// A read and its replacement run in one transaction, including across tabs and workers.
export function documentStore(name) {
  const open = new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('documents');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return async (key, update) => {
    const db = await open;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('documents', update ? 'readwrite' : 'readonly',
        update ? { durability: 'strict' } : undefined);
      const store = tx.objectStore('documents');
      const request = store.get(key);
      let result, failure;
      request.onsuccess = () => {
        try {
          result = update ? update(request.result) : request.result;
          if (update) store.put(result, key);
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure || tx.error || new Error('Storage transaction failed'));
    });
  };
}
