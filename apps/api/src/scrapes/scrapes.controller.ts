import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  Body,
  UseGuards,
  NotFoundException,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { ScrapesService } from './scrapes.service';
import { PrismaService } from '../prisma/prisma.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PrivilegesGuard, Privileges } from '../auth/privileges.guard';
import { currencyForPlatform, getExchangeRates, convertedLabels, convert } from '../common/currency';

@Controller('scrapes')
@UseGuards(JwtAuthGuard, PrivilegesGuard)
@ApiBearerAuth()
export class ScrapesController {
  constructor(
    private readonly scrapes: ScrapesService,
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  @Privileges('profiles.view')
  findAll(
    @Query('profileId') profileId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
  ) {
    if (profileId && from && to) {
      return this.scrapes.getByDateRange(
        profileId,
        new Date(from),
        new Date(to),
      );
    }
    if (profileId) {
      return this.scrapes.getLatest(profileId, limit ? parseInt(limit) : 30);
    }
    return this.scrapes.getAllToday();
  }

  @Get('profile/:profileId')
  @Privileges('profiles.view')
  getByProfile(
    @Param('profileId') profileId: string,
    @Query('limit') limit?: string,
  ) {
    return this.scrapes.getLatest(profileId, limit ? parseInt(limit) : 30);
  }

  @Get('today/:profileId')
  @Privileges('profiles.view')
  getToday(@Param('profileId') profileId: string) {
    return this.scrapes.getToday(profileId);
  }

  @Get('yesterday/:profileId')
  @Privileges('profiles.view')
  getYesterday(@Param('profileId') profileId: string) {
    return this.scrapes.getYesterday(profileId);
  }

  @Get('report')
  @Privileges('reports.view')
  getReport(
    @Query('profileIds') profileIds?: string,
    @Query('kind') kind?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const now = new Date();
    const fromDate = from ? new Date(from) : new Date(now.getFullYear(), now.getMonth(), 1);
    const toDate = to ? new Date(to) : now;
    return this.scrapes.getReport({
      profileIds: profileIds ? profileIds.split(',') : undefined,
      kind: kind || undefined,
      from: fromDate,
      to: toDate,
    });
  }

  @Get('summary')
  @Privileges('profiles.view')
  async getSummary(@Query('period') period?: string) {
    const { businessDayDate, yesterdayBusinessDate } = await import('../common/business-day');
    const targetDate = period === 'yesterday' ? yesterdayBusinessDate() : businessDayDate();

    const [scrapes, profiles] = await Promise.all([
      this.prisma.scrape.findMany({
        where: { reportDate: targetDate },
        include: { profile: true },
      }),
      this.prisma.profile.findMany(),
    ]);

    const byPlatform: Record<string, { dep: number; with: number; count: number; convLabels: string[] }> = {};
    let totalDep = 0;
    let totalWith = 0;

    const rates = await getExchangeRates();

    for (const s of scrapes) {
      const dep = s.totalDepositAmount ? Number(s.totalDepositAmount) : 0;
      const wit = s.totalWithdrawalAmount ? Number(s.totalWithdrawalAmount) : 0;
      totalDep += dep;
      totalWith += wit;
      const kind = s.profile?.kind || 'UNKNOWN';
      if (!byPlatform[kind]) byPlatform[kind] = { dep: 0, with: 0, count: 0, convLabels: [] };
      byPlatform[kind].dep += dep;
      byPlatform[kind].with += wit;
      byPlatform[kind].count++;
    }

    let totalDepUsd = 0;
    let totalWithUsd = 0;

    for (const [kind, data] of Object.entries(byPlatform)) {
      const currency = currencyForPlatform(kind);
      if (rates) {
        data.convLabels = convertedLabels(data.dep, currency, rates);
        const depUsd = convert(data.dep, currency, 'USD', rates);
        const withUsd = convert(data.with, currency, 'USD', rates);
        totalDepUsd += depUsd ?? 0;
        totalWithUsd += withUsd ?? 0;
      }
    }

    const fetched = scrapes.length;
    const total = profiles.length;
    const missing = profiles
      .filter((p) => !scrapes.find((s) => s.profileId === p.id))
      .map((p) => ({ name: p.name, status: p.status || 'NEVER' }));

    return {
      period: period === 'yesterday' ? 'yesterday' : 'today',
      date: targetDate.toISOString().slice(0, 10),
      fetched,
      total,
      platforms: Object.entries(byPlatform).map(([kind, data]) => {
        const currency = currencyForPlatform(kind);
        const depUsd = rates ? convert(data.dep, currency, 'USD', rates) : null;
        const withUsd = rates ? convert(data.with, currency, 'USD', rates) : null;
        return {
          kind,
          currency,
          count: data.count,
          dep: data.dep,
          with: data.with,
          net: data.dep - data.with,
          depUsd: depUsd ?? 0,
          withUsd: withUsd ?? 0,
          netUsd: (depUsd ?? 0) - (withUsd ?? 0),
          convLabels: data.convLabels,
        };
      }),
      totalDep,
      totalWith,
      totalNet: totalDep - totalWith,
      totalDepUsd,
      totalWithUsd,
      totalNetUsd: totalDepUsd - totalWithUsd,
      missing,
    };
  }

  @Post('fetch/:profileId')
  @Privileges('profiles.fetch')
  async fetch(
    @Param('profileId') profileId: string,
    @Body() body: { period?: 'today' | 'yesterday' },
  ) {
    const profile = await this.prisma.profile.findUnique({
      where: { id: profileId },
    });
    if (!profile) throw new NotFoundException('Profile not found');

    const period = body.period || 'today';

    if (period === 'yesterday') {
      return this.scrapes.fetchYesterday(profile);
    }

    return this.scrapes.runAndSave(profile, period);
  }
}
