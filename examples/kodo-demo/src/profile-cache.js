// Read-through cache in front of the slow profile service.
function createCache(loader) {
  const values = new Map();
  return {
    async get(key) {
      if (values.has(key)) return values.get(key);
      const value = await loader(key);
      values.set(key, value);
      return value;
    },
    delete(key) {
      values.delete(key);
    },
  };
}

module.exports = { createCache };
