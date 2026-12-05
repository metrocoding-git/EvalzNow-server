const db = require('../models');
const { PP_LIMIT_MESSAGE, overPpLimit } = require('../utils/ppLimit');
const AssessmentBlockManager = db.AssessmentBlockManager;
const Unit = db.Unit;
const Candidate = db.Candidate;
const InsertScore = db.InsertScore;
const { Op } = require('sequelize');

// GET all Assessment Blocks
exports.getAssessmentBlocks = async (req, res) => {
  try {
    const blocks = await AssessmentBlockManager.findAll({
      include: [
        { model: Unit, as: 'unit' },
        { model: Candidate, as: 'candidate' }
      ]
    });
    res.status(200).json(blocks);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Error fetching assessment blocks', error: error.message });
  }
};

// GET Assessment Blocks by Unit ID
exports.getAssessmentBlocksByUnitId = async (req, res) => {
  try {
    const { unitId } = req.params;

    const blocks = await AssessmentBlockManager.findAll({
      where: { unitId },
      include: [
        { model: Unit, as: 'unit' },
        { model: Candidate, as: 'candidate' }
      ]
    });


    res.status(200).json(blocks);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Error fetching assessment blocks by unitId', error: error.message });
  }
};

// POST create a new Assessment Block
exports.createAssessmentBlock = async (req, res) => {
  try {
    const { unitId, candidate_id, manageType, periodType, shortDescription, delivery } = req.body;

    // Validate required fields
    if (!unitId || !candidate_id || !manageType || !periodType || !delivery) {
      return res.status(400).json({ message: 'Missing required fields' });
    }

    // Ensure candidate exists
    const candidateExists = await Candidate.findByPk(candidate_id);
    if (!candidateExists) {
      return res.status(400).json({ message: 'Candidate not found' });
    }

    // Determine ppId based on manageType AND candidate
    let ppId;
    if (manageType === "Indirect") {
      const lastIndirect = await AssessmentBlockManager.findOne({
        where: { manageType: "Indirect", unitId, candidate_id },
        order: [["ppId", "ASC"]] // closest to zero (e.g. -1, -2, -3...)
      });
      ppId = lastIndirect ? lastIndirect.ppId - 1 : -1; // decrement
    } else if (manageType === "Direct") {
      const lastDirect = await AssessmentBlockManager.findOne({
        where: { manageType: "Direct", unitId, candidate_id },
        order: [["ppId", "DESC"]] // largest positive (e.g. 1, 2, 3...)
      });
      ppId = lastDirect ? lastDirect.ppId + 1 : 1; // increment
    } else {
      return res.status(400).json({ message: "Invalid manageType" });
    }
    if (overPpLimit(ppId)) {
      return res.status(400).json({ message: PP_LIMIT_MESSAGE });
    }

    // Create new block
    const newBlock = await AssessmentBlockManager.create({
      unitId,
      candidate_id,
      manageType,
      ppId,
      periodType,
      shortDescription,
      delivery
    });

    // Fetch created block with associations
    const blockWithRelations = await AssessmentBlockManager.findOne({
      where: { id: newBlock.id },
      include: [
        { model: Unit, as: 'unit' },
        { model: Candidate, as: 'candidate' }
      ]
    });

    res.status(201).json(blockWithRelations);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Error creating assessment block', error: error.message });
  }
};


// PUT update an Assessment Block
exports.updateAssessmentBlock = async (req, res) => {
  try {
    const { id } = req.params;

    if (req.body.candidate_id) {
      const candidateExists = await Candidate.findByPk(req.body.candidate_id);
      if (!candidateExists) {
        return res.status(400).json({ message: 'Candidate not found' });
      }
    }

    if (req.body.ppId !== undefined && overPpLimit(req.body.ppId)) {
      return res.status(400).json({ message: PP_LIMIT_MESSAGE });
    }

    const existingBlock = await AssessmentBlockManager.findByPk(id);

    const [updatedCount] = await AssessmentBlockManager.update(req.body, { where: { id } });
    if (updatedCount === 0) {
      return res.status(404).json({ message: 'No changes made' });
    }


    const updatedBlock = await AssessmentBlockManager.findOne({
      where: { id },
      include: [
        { model: Unit, as: 'unit' },
        { model: Candidate, as: 'candidate' }
      ]
    });


     // ===== STEP 1: If ppId changed =====
    if (req.body.ppId && req.body.ppId !== existingBlock.ppId) {
      const { unitId } = updatedBlock;
      const newPpId = req.body.ppId;

      // Update InsertScore.ppId for this block
      await InsertScore.update({ ppId: newPpId }, { where: { assessmentBlockId: id } });

      // Needs assessment / effectivity / neuroscience records follow the block
      await syncPpKeyedOnMove({
        unitId, candidateId: updatedBlock.candidate_id, oldPpId: existingBlock.ppId, newPpId: Number(newPpId), blockId: Number(id),
      });

      // The scores keep their own Critical Reference Dates. (Before, every score of the unit with the
      // new PP ID - also of the other candidates - was set to one date and the neighbouring PP IDs were
      // overwritten as well, which changed Day Counts / Productivity of candidates that were not moved.
      // Move Up / Move Down now uses POST /:id/swap.)
    }

    res.status(200).json(updatedBlock);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Error updating assessment block', error: error.message });
  }
};


// ---------------------------------------------------------------------------
// Records keyed by a candidate's PP ID (needs assessment, effectivity objects,
// neuroscience sessions) must follow when assessment blocks are moved or deleted,
// otherwise they end up attached to the wrong performance point.
// ---------------------------------------------------------------------------
const PP_KEYED_TABLES = [
  { model: () => db.CandidateNeedAssessment, candidateCol: "candidateId" },
  { model: () => db.EffectivityResponse, candidateCol: "candidateId" },
  { model: () => db.NeuroScienceSession, candidateCol: "candidateId" },
];

const tableNameOf = (M) => {
  const t = M.getTableName();
  return typeof t === "string" ? t : t.tableName;
};

/** Deleted block: drop its PP's records, then shift the following PP IDs like the scores. */
async function syncPpKeyedOnDelete({ unitId, candidateId, ppId, manageType, blockId }, transaction) {
  // Neuroscience sessions belong to the block itself.
  const sessions = await db.NeuroScienceSession.findAll({ where: { assessmentBlockId: blockId }, attributes: ["id"], raw: true, transaction });
  if (sessions.length) {
    const ids = sessions.map((x) => x.id);
    await db.NeuroScienceResponse.destroy({ where: { sessionId: ids }, transaction });
    await db.NeuroScienceSession.destroy({ where: { id: ids }, transaction });
  }

  for (const { model, candidateCol } of PP_KEYED_TABLES) {
    const M = model();
    if (!M) continue;
    // Another block of the same candidate may still use this PP ID (e.g. duplicated PP).
    const stillUsed = await AssessmentBlockManager.count({ where: { unitId, candidate_id: candidateId, ppId }, transaction });
    if (!stillUsed) await M.destroy({ where: { unitId, [candidateCol]: candidateId, ppId }, transaction });

    // Shift in an order that never collides with the unique (unit, candidate, PP ID) key.
    const table = tableNameOf(M);
    if (manageType === "Direct") {
      await db.sequelize.query(
        `UPDATE \`${table}\` SET ppId = ppId - 1 WHERE unitId = ? AND \`${candidateCol}\` = ? AND ppId > ? ORDER BY ppId ASC`,
        { replacements: [unitId, candidateId, ppId], transaction }
      );
    } else if (manageType === "Indirect") {
      await db.sequelize.query(
        `UPDATE \`${table}\` SET ppId = ppId + 1 WHERE unitId = ? AND \`${candidateCol}\` = ? AND ppId < ? ORDER BY ppId DESC`,
        { replacements: [unitId, candidateId, ppId], transaction }
      );
    }
  }
}

/** Block moved to another PP ID: move its PP's records too (when the target is free). */
async function syncPpKeyedOnMove({ unitId, candidateId, oldPpId, newPpId, blockId }) {
  await db.NeuroScienceSession.update({ ppId: newPpId }, { where: { assessmentBlockId: blockId } });
  const otherBlocksOnOld = await AssessmentBlockManager.count({ where: { unitId, candidate_id: candidateId, ppId: oldPpId } });
  if (otherBlocksOnOld) return; // the old PP ID is still in use -> keep its records there
  for (const M of [db.CandidateNeedAssessment, db.EffectivityResponse]) {
    if (!M) continue;
    const taken = await M.count({ where: { unitId, candidateId, ppId: newPpId } });
    if (!taken) await M.update({ ppId: newPpId }, { where: { unitId, candidateId, ppId: oldPpId } });
  }
}

// ---------------------------------------------------------------------------
// Move Up / Move Down = swap the PP IDs of two neighbouring blocks of one candidate.
// - The scores of each block follow the block (its ratios move to the new PP ID).
// - The Critical Reference Dates stay with the PP ID (the timeline of the candidate does not change):
//   a moved score takes the date the other block's score of the same sub PP ID had at that PP ID.
// - Needs assessment, effectivity and neuroscience records follow their block.
// - Nothing of the other candidates of the unit is touched. All in one transaction.
// ---------------------------------------------------------------------------
const dateKey = (s) => Number(s.subPpId ?? 0);

/** Dates of a PP ID (from its scores): sub PP ID -> date, plus the dates in order. */
function slotDates(scores) {
  const sorted = [...scores].filter((s) => s.criticalRefDate).sort((a, b) => dateKey(a) - dateKey(b) || a.id - b.id);
  return { bySub: new Map(sorted.map((s) => [dateKey(s), s.criticalRefDate])), list: sorted.map((s) => s.criticalRefDate) };
}

/** Date a moved score takes at its new PP ID (same sub PP ID, else same position, else its own date). */
function dateAtSlot(slot, score, index) {
  if (!slot.list.length) return score.criticalRefDate;
  if (slot.bySub.has(dateKey(score))) return slot.bySub.get(dateKey(score));
  return slot.list[Math.min(index, slot.list.length - 1)];
}

/** Exchange two PP IDs of one candidate in a table with a unique (unit, candidate, PP ID) key. */
async function exchangePp(M, candidateCol, { unitId, candidateId, ppA, ppB }, transaction) {
  if (!M) return;
  const table = tableNameOf(M);
  const temp = -900000000 - Number(candidateId); // never a real PP ID
  const q = (from, to) => db.sequelize.query(
    `UPDATE \`${table}\` SET ppId = ? WHERE unitId = ? AND \`${candidateCol}\` = ? AND ppId = ?`,
    { replacements: [to, unitId, candidateId, from], transaction }
  );
  await q(ppA, temp);
  await q(ppB, ppA);
  await q(temp, ppB);
}

exports.swapAssessmentBlocks = async (req, res) => {
  const transaction = await db.sequelize.transaction();
  try {
    const idA = Number(req.params.id);
    const idB = Number(req.body?.withBlockId);
    const lock = transaction.LOCK.UPDATE;
    const a = await AssessmentBlockManager.findByPk(idA, { transaction, lock });
    const b = idB ? await AssessmentBlockManager.findByPk(idB, { transaction, lock }) : null;
    if (!a || !b || a.id === b.id) {
      await transaction.rollback();
      return res.status(404).json({ message: 'Assessment block not found' });
    }
    if (a.unitId !== b.unitId || a.candidate_id !== b.candidate_id || a.manageType !== b.manageType) {
      await transaction.rollback();
      return res.status(400).json({ message: 'Only blocks of the same candidate and the same tab can be swapped' });
    }

    const unitId = a.unitId;
    const candidateId = a.candidate_id;
    const ppA = a.ppId;
    const ppB = b.ppId;
    const scoresOf = (block) => InsertScore.findAll({
      where: {
        unitId, candidate_id: candidateId,
        [Op.or]: [{ assessmentBlockId: block.id }, { assessmentBlockId: null, ppId: block.ppId }],
      },
      transaction, lock,
    });
    const scoresA = await scoresOf(a);
    const scoresB = await scoresOf(b);
    const slotA = slotDates(scoresA); // dates of PP ppA
    const slotB = slotDates(scoresB); // dates of PP ppB

    const move = async (scores, newPp, slot) => {
      const ordered = [...scores].sort((x, y) => dateKey(x) - dateKey(y) || x.id - y.id);
      for (let i = 0; i < ordered.length; i++) {
        const s = ordered[i];
        await s.update({ ppId: newPp, criticalRefDate: dateAtSlot(slot, s, i) }, { transaction });
      }
    };
    await move(scoresA, ppB, slotB);
    await move(scoresB, ppA, slotA);

    await a.update({ ppId: ppB }, { transaction });
    await b.update({ ppId: ppA }, { transaction });

    // Records of the candidate's PP IDs follow their block
    await db.NeuroScienceSession.update({ ppId: ppB }, { where: { assessmentBlockId: a.id }, transaction });
    await db.NeuroScienceSession.update({ ppId: ppA }, { where: { assessmentBlockId: b.id }, transaction });
    for (const { model, candidateCol } of PP_KEYED_TABLES) {
      const M = model();
      if (M === db.NeuroScienceSession) continue; // moved with the block above
      await exchangePp(M, candidateCol, { unitId, candidateId, ppA, ppB }, transaction);
    }

    await transaction.commit();
    const blocks = await AssessmentBlockManager.findAll({ where: { id: [a.id, b.id] } });
    res.status(200).json(blocks);
  } catch (error) {
    await transaction.rollback().catch(() => {});
    console.error(error);
    res.status(500).json({ message: 'Error moving assessment block', error: error.message });
  }
};

// DELETE an Assessment Block
exports.deleteAssessmentBlock = async (req, res) => {
  const transaction = await db.sequelize.transaction();
  try {
    const { id } = req.params;

    // Find the block to delete first
    const blockToDelete = await AssessmentBlockManager.findByPk(id);

    if (!blockToDelete) {
      await transaction.rollback();
      return res.status(404).json({ message: 'Assessment block not found' });
    }

    const { unitId, candidate_id, manageType, ppId } = blockToDelete;

    // Delete insert scores for this exact candidate + ppId
    await InsertScore.destroy({
      where: {
        unitId,
        candidate_id,
        ppId
      },
      transaction
    });

    // Delete the block
    await AssessmentBlockManager.destroy({ where: { id }, transaction });

    // Needs assessment / effectivity / neuroscience records follow the PP IDs
    // (runs before the blocks are shifted, so it sees the same PP IDs as the scores).
    await syncPpKeyedOnDelete({ unitId, candidateId: candidate_id, ppId, manageType, blockId: Number(id) }, transaction);

    // Adjust ppIds (ONLY for this candidate)
    if (manageType === "Direct") {
      // Direct: shift ppIds greater than deleted one DOWN by 1
      await AssessmentBlockManager.increment(
        { ppId: -1 },
        {
          where: {
            unitId,
            candidate_id,  // ✅ scope by candidate
            manageType,
            ppId: { [db.Sequelize.Op.gt]: ppId },
          },
          transaction,
        }
      );

      await InsertScore.increment(
        { ppId: -1 },
        {
          where: {
            unitId,
            candidate_id,  // ✅ scope by candidate
            ppId: { [db.Sequelize.Op.gt]: ppId },
          },
          transaction,
        }
      );
    } else if (manageType === "Indirect") {
      // Indirect: shift ppIds smaller (more negative) UP by 1
      await AssessmentBlockManager.increment(
        { ppId: 1 },
        {
          where: {
            unitId,
            candidate_id,  // ✅ scope by candidate
            manageType,
            ppId: { [db.Sequelize.Op.lt]: ppId },
          },
          transaction,
        }
      );

      await InsertScore.increment(
        { ppId: 1 },
        {
          where: {
            unitId,
            candidate_id,  // ✅ scope by candidate
            ppId: { [db.Sequelize.Op.lt]: ppId },
          },
          transaction,
        }
      );
    }

    await transaction.commit();
    res.status(200).json({ message: 'Assessment block deleted successfully and ppIds adjusted' });

  } catch (error) {
    await transaction.rollback();
    console.error(error);
    res.status(500).json({ message: 'Error deleting assessment block', error: error.message });
  }
};




// GET Assessment Block by Candidate ID and Unit ID
exports.getAssessmentBlockByCandidateAndUnit = async (req, res) => {
  try {
    const { unitId, candidateId, ppId } = req.params;

    if (!unitId || !candidateId) {
      return res.status(400).json({ message: "Missing unitId or candidateId" });
    }

    const block = await AssessmentBlockManager.findAll({
      where: { unitId, candidate_id: candidateId },
      include: [
        { model: Unit, as: 'unit' },
        { model: Candidate, as: 'candidate' }
      ]
    });


    res.status(200).json(block);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Error fetching assessment block', error: error.message });
  }
};


// POST duplicate assessment blocks for a unit
exports.duplicateAssessmentBlocks = async (req, res) => {
  const transaction = await db.sequelize.transaction();
  try {
    const { originalUnitId, newUnitId } = req.body;

    // Get all blocks from original unit
    const originalBlocks = await AssessmentBlockManager.findAll({
      where: { unitId: originalUnitId },
      order: [
        ['candidate_id', 'ASC'],
        ['manageType', 'ASC'],
        ['ppId', 'ASC']
      ]
    });

    // Group by candidate and type
    const blocksByCandidateAndType = {};
    originalBlocks.forEach(block => {
      const key = `${block.candidate_id}-${block.manageType}`;
      if (!blocksByCandidateAndType[key]) {
        blocksByCandidateAndType[key] = [];
      }
      blocksByCandidateAndType[key].push(block);
    });

    // Create new blocks with proper ppId sequencing
    const newBlocks = [];

    for (const [key, blocks] of Object.entries(blocksByCandidateAndType)) {
      const [candidate_id, manageType] = key.split('-');

      // Get the next available ppId for this candidate and type in the new unit
      let nextPpId;
      if (manageType === "Indirect") {
        const lastIndirect = await AssessmentBlockManager.findOne({
          where: { manageType: "Indirect", unitId: newUnitId, candidate_id },
          order: [["ppId", "ASC"]],
          transaction
        });
        nextPpId = lastIndirect ? lastIndirect.ppId - 1 : -1;
      } else {
        const lastDirect = await AssessmentBlockManager.findOne({
          where: { manageType: "Direct", unitId: newUnitId, candidate_id },
          order: [["ppId", "DESC"]],
          transaction
        });
        nextPpId = lastDirect ? lastDirect.ppId + 1 : 1;
      }

      // Create blocks in order
      for (const block of blocks) {
        if (overPpLimit(nextPpId)) {
          await transaction.rollback();
          return res.status(400).json({ message: PP_LIMIT_MESSAGE });
        }
        const newBlock = await AssessmentBlockManager.create({
          unitId: newUnitId,
          candidate_id: block.candidate_id,
          manageType: block.manageType,
          ppId: nextPpId,
          periodType: block.periodType,
          shortDescription: block.shortDescription,
          delivery: block.delivery
        }, { transaction });

        newBlocks.push(newBlock);

        // Update nextPpId
        if (manageType === "Indirect") {
          nextPpId--;
        } else {
          nextPpId++;
        }
      }
    }

    await transaction.commit();
    res.status(201).json(newBlocks);
  } catch (error) {
    await transaction.rollback();
    console.error(error);
    res.status(500).json({ message: 'Error duplicating assessment blocks', error: error.message });
  }
};