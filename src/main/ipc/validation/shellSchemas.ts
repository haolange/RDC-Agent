import { z } from 'zod';
import { ipcNonEmptyString, ipcString } from './IpcPayloadGuard';

export const AppGetAvatarDataUrlArgsSchema = z.tuple([ipcNonEmptyString(4096, 'avatarPath')]);

export const AppOpenPathArgsSchema = z.tuple([ipcNonEmptyString(4096, 'targetPath')]);

export const AppCopyTextArgsSchema = z.tuple([ipcString(2_000_000, 'text')]);

const pixel = (max: number) => z.number().int().min(0).max(max);

/** A rectangle of the sender's page in CSS pixels, as getBoundingClientRect gives it, rounded. */
export const AppCopyRegionImageArgsSchema = z.tuple([
  z.strictObject({ x: pixel(32_768), y: pixel(32_768), width: pixel(16_384).min(1), height: pixel(16_384).min(1) }),
]);

export const AppReportRendererFaultArgsSchema = z.tuple([
  z.strictObject({
    message: ipcString(2_000, 'message'),
    stack: ipcString(16_000, 'stack').optional(),
    componentStack: ipcString(16_000, 'componentStack').optional(),
  }),
]);
