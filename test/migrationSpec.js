const db = require('../lib/database');
const { createSampleDbDocuments } = require('./fixtures/sampleFixtures');

function createInMemoryCollection(initialDocs) {
  const docs = initialDocs.map((d) => Object.assign({}, d));
  const calls = { findOne: [], updateMany: [], updateOne: [] };

  function matches(doc, filter) {
    for (const [k, cond] of Object.entries(filter || {})) {
      if (cond && typeof cond === 'object' && '$exists' in cond) {
        const has = Object.prototype.hasOwnProperty.call(doc, k);
        if (cond.$exists !== has)
          return false;
      } else if (doc[k] !== cond) {
        return false;
      }
    }
    return true;
  }

  return {
    docs,
    calls,
    findOne: function(filter) {
      calls.findOne.push(filter);
      const found = docs.find((d) => matches(d, filter)) || null;
      return Promise.resolve(found);
    },
    updateMany: function(filter, update, options) {
      calls.updateMany.push({ filter, update, options });
      docs.forEach((doc) => {
        if (!matches(doc, filter))
          return;
        if (update.$set)
          Object.assign(doc, update.$set);
        if (update.$rename) {
          for (const [oldKey, newKey] of Object.entries(update.$rename)) {
            if (Object.prototype.hasOwnProperty.call(doc, oldKey)) {
              doc[newKey] = doc[oldKey];
              delete doc[oldKey];
            }
          }
        }
        if (update.$unset) {
          for (const key of Object.keys(update.$unset))
            delete doc[key];
        }
      });
      return Promise.resolve({ acknowledged: true });
    },
    updateOne: function(filter, update) {
      calls.updateOne.push({ filter, update });
      const doc = docs.find((d) => matches(d, filter));
      if (doc && update.$set)
        Object.assign(doc, update.$set);
      return Promise.resolve({ acknowledged: true, matchedCount: doc ? 1 : 0, modifiedCount: doc ? 1 : 0 });
    }
  };
}

describe('database migrations', function() {
  describe('check_add_db_field', function() {
    it('adds missing field only to documents lacking it and preserves existing values', function(done) {
      const model = createInMemoryCollection([
        { _id: 1, tx_type: 'pos' },
        { _id: 2 }
      ]);

      db.check_add_db_field(model, 'tx_type', null, function(changed, err) {
        expect(err).toBeNull();
        expect(changed).toBeTrue();
        expect(model.calls.updateMany.length).toEqual(1);
        expect(model.calls.updateMany[0].filter).toEqual({ tx_type: { $exists: false } });
        expect(model.docs[0].tx_type).toEqual('pos');
        expect(model.docs[1].tx_type).toBeNull();
        done();
      });
    });

    it('skips updateMany when all documents already have the field', function(done) {
      const model = createInMemoryCollection([
        { _id: 1, tx_type: 'pow' },
        { _id: 2, tx_type: 'pos' }
      ]);

      db.check_add_db_field(model, 'tx_type', null, function(changed, err) {
        expect(err).toBeNull();
        expect(changed).toBeFalse();
        expect(model.calls.updateMany.length).toEqual(0);
        done();
      });
    });

    it('propagates errors from updateMany', function(done) {
      const model = {
        findOne: () => Promise.resolve({ _id: 1 }),
        updateMany: () => Promise.reject(new Error('write failure'))
      };

      db.check_add_db_field(model, 'tx_type', null, function(changed, err) {
        expect(changed).toBeFalse();
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toEqual('write failure');
        done();
      });
    });
  });

  describe('check_rename_db_field', function() {
    it('renames field only when legacy documents contain the old field', function(done) {
      const model = createInMemoryCollection([
        { _id: 1, difficulty: 12.5 },
        { _id: 2, difficulty_pow: 99.1 }
      ]);

      db.check_rename_db_field(model, 'difficulty', 'difficulty_pow', function(changed, err) {
        expect(err).toBeNull();
        expect(changed).toBeTrue();
        expect(model.calls.findOne[0]).toEqual({ difficulty: { $exists: true } });
        expect(model.calls.updateMany.length).toEqual(1);
        expect(model.calls.updateMany[0].filter).toEqual({ difficulty: { $exists: true } });
        expect(model.docs[0].difficulty_pow).toEqual(12.5);
        expect(model.docs[0].difficulty).toBeUndefined();
        expect(model.docs[1].difficulty_pow).toEqual(99.1);
        done();
      });
    });

    it('does not run updateMany on modern collections without the old field', function(done) {
      const model = createInMemoryCollection([
        { _id: 1, difficulty_pow: 10 },
        { _id: 2, difficulty_pow: 20 }
      ]);

      db.check_rename_db_field(model, 'difficulty', 'difficulty_pow', function(changed, err) {
        expect(err).toBeNull();
        expect(changed).toBeFalse();
        expect(model.calls.updateMany.length).toEqual(0);
        done();
      });
    });
  });

  describe('check_remove_db_field', function() {
    it('unsets field only on documents that have it', function(done) {
      const model = createInMemoryCollection([
        { _id: 1, name: 'old_claim' },
        { _id: 2 }
      ]);

      db.check_remove_db_field(model, 'name', function(changed, err) {
        expect(err).toBeNull();
        expect(changed).toBeTrue();
        expect(model.calls.updateMany[0].filter).toEqual({ name: { $exists: true } });
        expect(model.docs[0].name).toBeUndefined();
        done();
      });
    });
  });

  describe('run_schema_migrations (schema_version gating)', function() {
    it('skips all migration steps when schema_version is already at targetVersion', function(done) {
      const statsModel = createInMemoryCollection([
        { coin: 'Blackcoin', schema_version: db.TARGET_SCHEMA_VERSION }
      ]);
      let stepRan = false;

      db.run_schema_migrations('Blackcoin', function(err, result) {
        expect(err).toBeNull();
        expect(result.skipped).toBeTrue();
        expect(result.schema_version).toEqual(db.TARGET_SCHEMA_VERSION);
        expect(stepRan).toBeFalse();
        expect(statsModel.calls.updateOne.length).toEqual(0);
        done();
      }, {
        Stats: statsModel,
        steps: [
          (next) => { stepRan = true; next(null); }
        ]
      });
    });

    it('advances schema_version only after all steps succeed', function(done) {
      const statsModel = createInMemoryCollection([
        { coin: 'Blackcoin', schema_version: 0 }
      ]);
      const order = [];

      db.run_schema_migrations('Blackcoin', function(err, result) {
        expect(err).toBeNull();
        expect(result.skipped).toBeFalse();
        expect(result.schema_version).toEqual(db.TARGET_SCHEMA_VERSION);
        expect(order).toEqual(['step1', 'step2']);
        expect(statsModel.docs[0].schema_version).toEqual(db.TARGET_SCHEMA_VERSION);
        done();
      }, {
        Stats: statsModel,
        steps: [
          (next) => { order.push('step1'); next(null); },
          (next) => { order.push('step2'); next(null); }
        ]
      });
    });

    it('does not advance schema_version when any step fails', function(done) {
      const statsModel = createInMemoryCollection([
        { coin: 'Blackcoin', schema_version: 0 }
      ]);

      db.run_schema_migrations('Blackcoin', function(err, result) {
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toEqual('partial migration failure');
        expect(result.skipped).toBeFalse();
        expect(result.schema_version).toEqual(0);
        expect(statsModel.docs[0].schema_version).toEqual(0);
        expect(statsModel.calls.updateOne.length).toEqual(0);
        done();
      }, {
        Stats: statsModel,
        steps: [
          (next) => next(null),
          (next) => next(new Error('partial migration failure')),
          (next) => next(null)
        ]
      });
    });

    it('re-runs migrations when targetVersion is bumped', function(done) {
      const sample = createSampleDbDocuments();
      const statsModel = createInMemoryCollection([sample.stats]);
      let ran = 0;

      db.run_schema_migrations('Blackcoin', function(err, result) {
        expect(err).toBeNull();
        expect(result.skipped).toBeFalse();
        expect(result.schema_version).toEqual(db.TARGET_SCHEMA_VERSION + 1);
        expect(ran).toEqual(1);
        expect(statsModel.docs[0].schema_version).toEqual(db.TARGET_SCHEMA_VERSION + 1);
        done();
      }, {
        Stats: statsModel,
        targetVersion: db.TARGET_SCHEMA_VERSION + 1,
        steps: [
          (next) => { ran++; next(null); }
        ]
      });
    });

    it('returns an error when no Stats document exists for the coin', function(done) {
      const statsModel = createInMemoryCollection([]);
      let stepRan = false;

      db.run_schema_migrations('Blackcoin', function(err, result) {
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toContain('Stats document not found');
        expect(result.skipped).toBeFalse();
        expect(stepRan).toBeFalse();
        done();
      }, {
        Stats: statsModel,
        steps: [
          (next) => { stepRan = true; next(null); }
        ]
      });
    });

    it('returns an error when updateOne matches zero Stats documents', function(done) {
      const sample = createSampleDbDocuments();
      const statsDoc = Object.assign({}, sample.stats, { schema_version: 0 });
      const statsModel = {
        findOne: () => Promise.resolve(statsDoc),
        updateOne: () => Promise.resolve({ acknowledged: true, matchedCount: 0, modifiedCount: 0 })
      };

      db.run_schema_migrations('Blackcoin', function(err, result) {
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toContain('Stats document not found');
        expect(result.schema_version).toEqual(0);
        done();
      }, {
        Stats: statsModel,
        steps: [
          (next) => next(null)
        ]
      });
    });
  });

  describe('initialize_data_startup error propagation', function() {
    it('fails fast and propagates error when check_stats fails', function(done) {
      const origCheckStats = db.check_stats;
      const origCreateStats = db.create_stats;
      let createCalled = false;

      db.check_stats = function(_coin, cb) {
        cb(false, new Error('stats check failed'));
      };
      db.create_stats = function() {
        createCalled = true;
      };

      db.initialize_data_startup(function(err) {
        db.check_stats = origCheckStats;
        db.create_stats = origCreateStats;
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toEqual('stats check failed');
        expect(createCalled).toBeFalse();
        done();
      });
    });
  });
});
