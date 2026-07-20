import { IsBoolean } from 'class-validator';

export class SetConsentDto {
  @IsBoolean()
  optedIn!: boolean;
}
