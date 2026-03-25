import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  OneToMany,
} from 'typeorm';
import { Plant } from './Plant';

@Entity('areas')
export class Area {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column()
  deviceId!: string;

  @Column()
  name!: string;

  @Column({ nullable: true })
  description?: string;

  @Column({ nullable: true })
  location?: string;

  @Column({ nullable: true })
  soilType?: string;

  @Column({ type: 'decimal', nullable: true })
  phMin?: number;

  @Column({ type: 'decimal', nullable: true })
  phMax?: number;

  @Column({ nullable: true })
  lightCondition?: string;

  @Column({ default: false })
  archived!: boolean;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;

  @OneToMany(() => Plant, (plant) => plant.area)
  plants?: Plant[];
}
