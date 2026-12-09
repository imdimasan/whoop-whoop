import type { TOpenAIModel } from "../config/models";

export interface IConfig {
  telegram: {
    botToken: string;
    botUsername: string;
  };
  openai: {
    apiKey: string;
    model: TOpenAIModel;
  };
  images: {
    dailyLimit: number;
    minConfidence: number;
  };
  logging: {
    level: string;
  };
}
