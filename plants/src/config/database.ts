import 'reflect-metadata';
import { DataSource, DataSourceOptions } from 'typeorm';
import { Area } from '../entities/Area';
import { Plant } from '../entities/Plant';
import { PlantSpecies } from '../entities/PlantSpecies';

const isTest = process.env.NODE_ENV === 'test';

export const dataSourceOptions: DataSourceOptions = {
  type: 'postgres',
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  username: process.env.DB_USERNAME || 'plantera',
  password: process.env.DB_PASSWORD || 'plantera_secret',
  database: process.env.DB_DATABASE || (isTest ? 'plantera_test' : 'plantera'),
  entities: [Area, Plant, PlantSpecies],
  synchronize: isTest,
  logging: process.env.NODE_ENV === 'development' ? ['error'] : false,
  migrations: ['dist/migrations/*.js'],
};

export const AppDataSource = new DataSource(dataSourceOptions);
