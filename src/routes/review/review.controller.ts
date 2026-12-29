import type { Request, Response } from "express";
import * as z from "zod/v4";
import { catchAsync } from "../../utils/catchAsync.ts";
import { listStudyQueue } from "../../services/studyQueue.service.ts";
import { StudyQueueQuerySchema } from "../../utils/reviewSchema.ts";
import { ValidationError } from "../../utils/appError.ts";
import {
  submitReview,
  listDueCards,
  getProgress,
} from "../../services/review.service.ts";

export const httpSubmitReview = catchAsync(
  async (req: Request, res: Response) => {
    const result = await submitReview(req.user, req.body);
    res.status(201).json({ success: true, data: result });
  },
);

export const httpGetDueCards = catchAsync(
  async (req: Request, res: Response) => {
    const cards = await listDueCards(req.user);
    res.status(200).json({ success: true, data: cards });
  },
);

export const httpGetStudyQueue = catchAsync(
  async (req: Request, res: Response) => {
    const query = StudyQueueQuerySchema.safeParse(req.query);
    if (!query.success) {
      throw new ValidationError(
        "Validation failed",
        z.treeifyError(query.error),
      );
    }
    const data = await listStudyQueue(req.user, query.data);
    res.status(200).json({ success: true, data });
  },
);

export const httpGetProgress = catchAsync(
  async (req: Request, res: Response) => {
    const { cardId } = req.params;
    const progress = await getProgress(req.user, cardId);
    res.status(200).json({ success: true, data: progress });
  },
);
