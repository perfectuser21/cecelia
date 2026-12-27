import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { ROLES } from '../role-registry.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const repository = /^[\w-][\w.-]*\/[\w-][\w.-]*$/;

export function studioOwners(pool) {
  const router = Router();
  const limit = rateLimit({windowMs: 60_000, limit: 30, standardHeaders:'draft-7', legacyHeaders:false});
  router.post('/', limit, async (req, res) => {
    const jobs = req.body;
    if (!Array.isArray(jobs) || !jobs.length || jobs.length > 100 ||
        jobs.some(job => typeof job?.id !== 'string' || !uuid.test(job.id) ||
          typeof job.repo !== 'string' || job.repo.length > 200 || !repository.test(job.repo))) {
      return res.sendStatus(400);
    }
    try {
      const {rows} = await pool.query(`
        SELECT id, assigned_to, owner_role, COALESCE(payload->>'base_repo', payload->>'repo') AS repo
        FROM tasks WHERE id = ANY($1::uuid[])`, [jobs.map(job => job.id)]);
      const tasks = new Map(rows.map(row => [row.id, row]));
      res.json(jobs.map(({id, repo}) => {
        const task = tasks.get(id);
        const role = task?.assigned_to ?? task?.owner_role;
        const matches = [repo, 'https://github.com/' + repo];
        if (repo.startsWith('perfectuser21/')) matches.push(repo.split('/')[1]);
        if (!task || !Object.hasOwn(ROLES, role) || (task.owner_role && task.owner_role !== role)
            || (task.repo && !matches.includes(task.repo))) return null;
        return role;
      }));
    } catch {
      res.sendStatus(503);
    }
  });
  return router;
}
