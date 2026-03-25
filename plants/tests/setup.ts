import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { Area } from '../src/entities/Area';
import { Plant } from '../src/entities/Plant';
import { PlantSpecies } from '../src/entities/PlantSpecies';

process.env.NODE_ENV = 'test';

export let testDataSource: DataSource;

export async function setupTestDb(): Promise<DataSource> {
  testDataSource = new DataSource({
    type: 'postgres',
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    username: process.env.DB_USERNAME || 'plantera',
    password: process.env.DB_PASSWORD || 'plantera_secret',
    database: 'plantera_test',
    entities: [Area, Plant, PlantSpecies],
    synchronize: true,
    dropSchema: true,
  });

  await testDataSource.initialize();
  return testDataSource;
}

export async function teardownTestDb(): Promise<void> {
  if (testDataSource?.isInitialized) {
    await testDataSource.destroy();
  }
}
