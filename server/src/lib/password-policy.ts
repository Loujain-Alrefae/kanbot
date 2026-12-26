import { z } from 'zod';

export const passwordPolicy = z.string().min(8, 'Password must be at least 8 characters').max(200);
