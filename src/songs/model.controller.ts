import { Controller, Get, Res, Headers, Logger, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import axios from 'axios';
import { OptionalAuthGuard } from '../auth/optional-auth.guard';

@UseGuards(OptionalAuthGuard)
@Controller('model')
export class ModelController {
  private readonly logger = new Logger(ModelController.name);

  @Get('whisper')
  async downloadWhisperModel(@Res() res: Response): Promise<void> {
    const modelUrl = process.env.WHISPER_MODEL_URL || 'https://firebasestorage.googleapis.com/v0/b/music-app-e8267.firebasestorage.app/o/whisper%2Fggml-base.q5_0.bin?alt=media';
    try {
      const response = await axios.get(modelUrl, { responseType: 'stream' });
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', 'attachment; filename="ggml-base.q5_1.bin"');
      response.data.pipe(res);
    } catch (error) {
      this.logger.error(`Whisper model download failed: ${(error as Error).message}`);
      res.status(500).json({ message: 'Failed to download model from storage' });
    }
  }
}
