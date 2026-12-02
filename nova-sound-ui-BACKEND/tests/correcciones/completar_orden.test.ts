// Completar orden: cierre formal solo con ensamble y prueba funcional completos
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { app } from '../../src/app.js';
import { crearEntorno, loginComo, bearer } from '../helpers/entorno.js';

const TODO_OK = { valida_encendido: true, valida_audio: true, valida_carga: true, valida_bluetooth: true };

describe('Completar orden de producción', () => {
  let pg: Awaited<ReturnType<typeof crearEntorno>>['pg'];
  const tk: Record<string, string> = {};
  const como = (quien: string) => ({
    post: (url: string) => request(app).post(url).set('Authorization', bearer(tk[quien])),
    patch: (url: string) => request(app).patch(url).set('Authorization', bearer(tk[quien])),
  });
  const completar = (quien: string, id: number) => como(quien).patch(`/api/ordenes/${id}/completar`).send({});
  const nuevaOrden = async (folio: string, cantidad: number) =>
    (await como('subgerente_ns').post('/api/ordenes').send({
      folio, id_cliente: 1, id_modelo: 3, id_color: 1, cantidad, fecha_compromiso: '2030-01-15', id_linea_asignada: 1,
    })).body.data.id as number;

  beforeAll(async () => {
    ({ pg } = await crearEntorno());
    for (const u of ['subgerente_ns', 'operador_ns', 'lider_ns']) tk[u] = await loginComo(u);
  });

  it('exige ensamble completo, prueba de cada pieza y re-prueba de las reprobadas', async () => {
    const id = await nuevaOrden('ORD-CMP-001', 3);

    const sinEnsamble = await completar('subgerente_ns', id);
    expect(sinEnsamble.status).toBe(400);
    expect(sinEnsamble.body.error).toContain('0 de 3 piezas ensambladas');

    await como('operador_ns').post('/api/ensamble/conteo').send({ id_orden: id, cantidad: 3 });
    const sinPruebas = await completar('subgerente_ns', id);
    expect(sinPruebas.status).toBe(400);
    expect(sinPruebas.body.error).toContain('faltan 3 pieza(s) por pasar a Prueba funcional');

    await como('operador_ns').post('/api/pruebas/evaluar').send({ id_orden: id, ...TODO_OK });
    await como('operador_ns').post('/api/pruebas/evaluar').send({ id_orden: id, ...TODO_OK });
    await como('operador_ns').post('/api/pruebas/evaluar').send({ id_orden: id, ...TODO_OK, valida_carga: false, id_defecto: 5 });
    const conReprobada = await completar('subgerente_ns', id);
    expect(conReprobada.status).toBe(400);
    expect(conReprobada.body.error).toContain('pendientes de re-prueba');

    const reprobada = (await pg.query<any>(
      "SELECT id FROM prueba_funcional WHERE id_orden = $1 AND estado_prueba = 'Reprobada'", [id]
    )).rows[0].id;
    const re = await como('operador_ns').post('/api/pruebas/evaluar').send({ id_orden: id, ...TODO_OK, id_prueba_origen: Number(reprobada) });
    expect(re.status).toBeLessThan(300);

    expect((await completar('lider_ns', id)).status).toBe(403);

    const ok = await completar('subgerente_ns', id);
    expect(ok.status).toBe(200);
    expect(ok.body.data.estado).toBe('Completada');
    const hist = (await pg.query<any>(
      "SELECT estado_nuevo FROM historial_ordenes WHERE id_orden = $1 AND accion = 'Orden Completada'", [id]
    )).rows;
    expect(hist).toHaveLength(1);

    expect((await completar('subgerente_ns', id)).status).toBe(409);
  });

  it('pausar exige motivo, bloquea ensamble/pruebas/completar y reanudar regresa al estado según avance', async () => {
    const id = await nuevaOrden('ORD-PAU-001', 2);
    await como('operador_ns').post('/api/ensamble/conteo').send({ id_orden: id, cantidad: 1 });

    expect((await como('subgerente_ns').patch(`/api/ordenes/${id}/pausar`).send({ motivo: 'x' })).status).toBe(400);
    expect((await como('lider_ns').patch(`/api/ordenes/${id}/pausar`).send({ motivo: 'Falta material' })).status).toBe(403);

    const pausa = await como('subgerente_ns').patch(`/api/ordenes/${id}/pausar`).send({ motivo: 'Falta material' });
    expect(pausa.status).toBe(200);
    expect(pausa.body.data.estado).toBe('Pausada');
    expect((await como('subgerente_ns').patch(`/api/ordenes/${id}/pausar`).send({ motivo: 'Otra vez' })).status).toBe(409);

    const ens = await como('operador_ns').post('/api/ensamble/conteo').send({ id_orden: id, cantidad: 1 });
    expect(ens.status).toBe(400);
    expect(ens.body.error).toContain('Pausada');
    const prb = await como('operador_ns').post('/api/pruebas/evaluar').send({ id_orden: id, ...TODO_OK });
    expect(prb.status).toBe(400);
    expect(prb.body.error).toContain('Pausada');
    expect((await completar('subgerente_ns', id)).status).toBe(400);

    const re = await como('subgerente_ns').patch(`/api/ordenes/${id}/reanudar`).send({});
    expect(re.status).toBe(200);
    expect(re.body.data.estado).toBe('En Proceso');
    expect((await como('subgerente_ns').patch(`/api/ordenes/${id}/reanudar`).send({})).status).toBe(409);
    expect((await como('operador_ns').post('/api/ensamble/conteo').send({ id_orden: id, cantidad: 1 })).status).toBeLessThan(300);

    const sinAvance = await nuevaOrden('ORD-PAU-002', 2);
    await como('subgerente_ns').patch(`/api/ordenes/${sinAvance}/pausar`).send({ motivo: 'Cambio de prioridad' });
    const re2 = await como('subgerente_ns').patch(`/api/ordenes/${sinAvance}/reanudar`).send({});
    expect(re2.body.data.estado).toBe('Asignada');

    const acciones = (await pg.query<any>(
      "SELECT accion FROM historial_ordenes WHERE id_orden = $1 AND accion IN ('Pausa de Orden', 'Reanudación de Orden') ORDER BY id", [id]
    )).rows.map((r: any) => r.accion);
    expect(acciones).toEqual(['Pausa de Orden', 'Reanudación de Orden']);
  });

  it('no se puede marcar Completada desde la edición general', async () => {
    const id = await nuevaOrden('ORD-CMP-002', 2);
    const r = await como('subgerente_ns').patch(`/api/ordenes/${id}`).send({ estado: 'Completada', motivo: 'Intento directo' });
    expect(r.status).toBe(400);
    const p = await como('subgerente_ns').patch(`/api/ordenes/${id}`).send({ estado: 'Pausada', motivo: 'Intento directo' });
    expect(p.status).toBe(400);
  });
});
