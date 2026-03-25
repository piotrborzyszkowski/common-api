import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
} from 'typeorm';

@Entity('plant_species')
export class PlantSpecies {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column()
  commonName!: string;

  @Column()
  scientificName!: string;

  @Column({ type: 'text', nullable: true })
  shortDescription?: string;

  @Column({ nullable: true })
  soilType?: string;

  @Column({ type: 'decimal', nullable: true })
  phMin?: number;

  @Column({ type: 'decimal', nullable: true })
  phMax?: number;

  @Column({ nullable: true })
  lightPreference?: string;

  @Column({ nullable: true })
  waterNeeds?: string;

  @Column({ nullable: true })
  growthRate?: string;

  @Column({ nullable: true })
  matureSize?: string;

  @Column({ type: 'simple-array', nullable: true })
  tags?: string[];

  @CreateDateColumn()
  createdAt!: Date;
}
