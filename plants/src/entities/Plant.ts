import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { Area } from './Area';
import { PlantSpecies } from './PlantSpecies';

export type PlantStatus = 'planned' | 'planted' | 'removed';

@Entity('plants')
export class Plant {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column()
  deviceId!: string;

  @Column()
  nickname!: string;

  @Column({ nullable: true })
  notes?: string;

  @Column({ type: 'varchar', default: 'planned' })
  status!: PlantStatus;

  @Column({ nullable: true })
  speciesId?: string;

  @ManyToOne(() => PlantSpecies, { nullable: true, eager: false })
  @JoinColumn({ name: 'speciesId' })
  species?: PlantSpecies;

  @Column({ nullable: true })
  areaId?: string;

  @ManyToOne(() => Area, (area) => area.plants, { nullable: true, eager: false })
  @JoinColumn({ name: 'areaId' })
  area?: Area;

  @Column({ type: 'timestamp', nullable: true })
  plantedAt?: Date;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
