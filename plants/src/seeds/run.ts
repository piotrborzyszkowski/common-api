import 'reflect-metadata';
import dotenv from 'dotenv';
dotenv.config();

import { AppDataSource } from '../config/database';
import { PlantSpecies } from '../entities/PlantSpecies';
import { speciesSeedData } from './speciesData';

async function seed() {
  await AppDataSource.initialize();
  const repo = AppDataSource.getRepository(PlantSpecies);

  const count = await repo.count();
  if (count > 0) {
    console.log(`Catalog already has ${count} species, skipping seed.`);
    await AppDataSource.destroy();
    return;
  }

  const entities = speciesSeedData.map((data) => repo.create(data));
  await repo.save(entities);
  console.log(`Seeded ${entities.length} plant species.`);
  await AppDataSource.destroy();
}

seed().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
