/**
 * 2026-12 list updates:
 *  - Each Unit/Capsule can have a maximum of 2500 performance points (+/-) per candidate
 *    (Direct PP IDs 1 … 2500, Indirect PP IDs -1 … -2500).
 *  - Schedule Impact spelling "Miletone (...)" is fixed to "Milestone (...)" in stored scores.
 * Needs TEST_ALLOW_DB_RESET=1 and a dedicated test database.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

if (process.env.TEST_ALLOW_DB_RESET === '1') {
  const app = require('../src/app');
  const db = require('../src/models');
  const { seed, PASSWORD } = require('./helpers/seed');
  const { ensureDb } = require('../src/config/ensureDb');
  let S; let tok;
  const auth = () => ({ Authorization: `Bearer ${tok}` });
  const post = (p, b) => request(app).post(`/api/v1${p}`).set(auth()).send(b);
  const put = (p, b) => request(app).put(`/api/v1${p}`).set(auth()).send(b);
  const LIMIT = /maximum of 2500 performance points/;

  describe('List updates (2026-12)', () => {
    before(async () => {
      S = await seed({ candidatesPerClient: 2, scoresPerCandidate: 1 });
      await ensureDb();
      tok = (await request(app).post('/api/v1/account').send({ username: 'admina@test.com', password: PASSWORD })).body.token;
    });
    after(async () => { await db.sequelize.close(); });

    it('LU-01 unit: Direct PP ID 2500 is allowed, 2501 is refused', async () => {
      const unitId = S.units.A.id; const cand = S.candidates.A[0].id;
      await db.AssessmentBlockManager.update({ ppId: 2499 }, { where: { unitId, candidate_id: cand } });
      const ok = await post('/assessment_block_manager', { unitId, candidate_id: cand, manageType: 'Direct', periodType: 'Week', delivery: 'Onsite' });
      assert.equal(ok.status, 201, JSON.stringify(ok.body));
      assert.equal(ok.body.ppId, 2500);
      const over = await post('/assessment_block_manager', { unitId, candidate_id: cand, manageType: 'Direct', periodType: 'Week', delivery: 'Onsite' });
      assert.equal(over.status, 400);
      assert.match(over.body.message, LIMIT);
      assert.equal(await db.AssessmentBlockManager.count({ where: { unitId, candidate_id: cand, ppId: 2501 } }), 0);
    });

    it('LU-02 unit: Indirect PP ID -2501 is refused; editing a PP ID past the limit is refused', async () => {
      const unitId = S.units.A.id; const cand = S.candidates.A[1].id;
      await db.AssessmentBlockManager.create({ unitId, candidate_id: cand, manageType: 'Indirect', ppId: -2500, periodType: 'Week', delivery: 'Onsite' });
      const over = await post('/assessment_block_manager', { unitId, candidate_id: cand, manageType: 'Indirect', periodType: 'Week', delivery: 'Onsite' });
      assert.equal(over.status, 400);
      assert.match(over.body.message, LIMIT);
      const direct = S.blocks.A[1];
      const edit = await put(`/assessment_block_manager/${direct.id}`, { ppId: 2501 });
      assert.equal(edit.status, 400);
      assert.equal((await db.AssessmentBlockManager.findByPk(direct.id)).ppId, 1);
    });

    it('LU-03 capsule: PP ID 2501 is refused on create and on edit', async () => {
      const cand = S.candidates.A[0].id;
      const c = await post('/capsules', {
        capsuleName: 'Limit', capsuleId: 'CC-LIM', capsuleStartDate: '2026-01-05', capsuleType: 'Capacity - Combined',
        signatureProfile: 'Case 1: Solid Balanced', environment: 'Clinical-Neuro', frameworkAge: '1-2 years',
      });
      assert.equal(c.status, 201, JSON.stringify(c.body));
      assert.equal((await post('/capsules/roster', { capsuleId: c.body.id, candidateId: cand })).status, 201);
      const b = await post('/capsules/blocks', { capsuleId: c.body.id, candidate_id: cand, manageType: 'Direct', periodType: 'Week', delivery: 'Onsite' });
      assert.equal(b.status, 201, JSON.stringify(b.body));
      const edit = await put(`/capsules/blocks/${b.body.id}`, { ppId: 2501 });
      assert.equal(edit.status, 400);
      assert.match(edit.body.message, LIMIT);
      assert.equal((await put(`/capsules/blocks/${b.body.id}`, { ppId: 2500 })).status, 200);
      // 2500 Direct blocks now "exist" by count: fill up to the limit, then one more is refused
      const rows = [];
      for (let i = 1; i < 2500; i++) rows.push({ capsuleId: c.body.id, candidate_id: cand, manageType: 'Direct', ppId: i, periodType: 'Week' });
      await db.CapsuleBlock.bulkCreate(rows, { validate: false });
      const over = await post('/capsules/blocks', { capsuleId: c.body.id, candidate_id: cand, manageType: 'Direct', periodType: 'Week', delivery: 'Onsite' });
      assert.equal(over.status, 400);
      assert.match(over.body.message, LIMIT);
    });

    it('LU-04 stored "Miletone (...)" Schedule Impact values are corrected at start-up', async () => {
      const s = await db.InsertScore.findOne({ where: { unitId: S.units.A.id } });
      await s.update({ scheduleImpact: 'Miletone (overdue)' });
      const blk = await db.CapsuleBlock.findOne();
      const cs = await db.CapsuleScore.create({
        capsuleId: blk.capsuleId, candidate_id: blk.candidate_id, blockId: blk.id, ppId: blk.ppId, capacity: 'Occipital Lobe (L)',
        data: { scheduleImpact: 'Miletone (due)', workflowStage: 'Other' },
      });
      await ensureDb();
      assert.equal((await db.InsertScore.findByPk(s.id)).scheduleImpact, 'Milestone (overdue)');
      const d = (await db.CapsuleScore.findByPk(cs.id)).data;
      assert.equal(d.scheduleImpact, 'Milestone (due)');
      assert.equal(d.workflowStage, 'Other');
      await ensureDb(); // running again changes nothing
      assert.equal((await db.InsertScore.findByPk(s.id)).scheduleImpact, 'Milestone (overdue)');
    });
  });
}
