// Archivio locale delle visite (IndexedDB): registrazioni, trascrizioni e recap restano sul telefono.

const req = r => new Promise((res, rej) => {
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});

let dbp;
function open() {
  if (!dbp) {
    const r = indexedDB.open('recapp-visite', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('visits', { keyPath: 'id' });
      r.result.createObjectStore('audio', { keyPath: 'id' }); // blob delle registrazioni, separati per non appesantire l'elenco
    };
    dbp = req(r);
  }
  return dbp;
}

async function store(name, mode = 'readonly') {
  return (await open()).transaction(name, mode).objectStore(name);
}

export const put = async (name, v) => req((await store(name, 'readwrite')).put(v));
export const get = async (name, key) => req((await store(name)).get(key));
export const del = async (name, key) => req((await store(name, 'readwrite')).delete(key));
export const all = async name => req((await store(name)).getAll());
