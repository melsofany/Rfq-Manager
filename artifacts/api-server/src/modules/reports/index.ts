/**
 * Reports Module — التقارير والتحليلات
 *
 * Covers: dashboard analytics, audit log, and Google Sheets
 *         bi-directional sync.
 *
 * Routes mounted:
 *   GET /analytics/*
 *   GET /audit
 *   POST /sync/run
 *   GET  /sync/status
 */
import { Router, type IRouter } from "express";
import analyticsRouter from "./analytics";
import auditRouter from "./audit";
import syncRouter from "./sync";
import dataEntryRouter from "./data-entry";
import procurementKpisRouter from "./procurement-kpis";
import itemKpisRouter from "./item-kpis";
import rfqKpisRouter from "./rfq-kpis";
import employeeKpisRouter from "./employee-kpis";
import websiteAnalyticsRouter from "./website-analytics";

const router: IRouter = Router();

router.use(analyticsRouter);
router.use(dataEntryRouter);
router.use(procurementKpisRouter);
router.use(itemKpisRouter);
router.use(rfqKpisRouter);
router.use(employeeKpisRouter);
router.use(websiteAnalyticsRouter);
router.use(auditRouter);
router.use(syncRouter);

export default router;
